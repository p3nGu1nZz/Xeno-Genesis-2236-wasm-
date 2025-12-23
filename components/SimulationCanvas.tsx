import React, { useRef, useEffect, useLayoutEffect } from 'react';
import { Xenobot, CameraState, Food } from '../types';
import { COLORS, FOOD_RADIUS } from '../constants';
import { flattenSimulationData } from '../services/physicsEngine';

// --- WebGPU Types Polyfill ---
// These types allow the code to compile in environments where @webgpu/types is not present.
type GPUDevice = any;
type GPUCanvasContext = any;
type GPURenderPipeline = any;
type GPUBuffer = any;
type GPUBindGroup = any;
type GPURenderPassDescriptor = any;
type GPUAdapter = any;

const GPUBufferUsage = {
  MAP_READ: 0x0001,
  MAP_WRITE: 0x0002,
  COPY_SRC: 0x0004,
  COPY_DST: 0x0008,
  INDEX: 0x0010,
  VERTEX: 0x0020,
  UNIFORM: 0x0040,
  STORAGE: 0x0080,
  INDIRECT: 0x0100,
  QUERY_RESOLVE: 0x0200,
};

// WGSL Shader Definition
// Replaces GLSL. Uses Storage Buffers for reading unlimited particles.
// Includes quad generation logic in vertex shader to support instanced drawing.
const WGSL_SHADER = `
struct Uniforms {
  resolution: vec2f,
  offset: vec2f,
  zoom: f32,
  time: f32,
};

@group(0) @binding(0) var<storage, read> particleData: array<f32>;
@group(0) @binding(1) var<uniform> config: Uniforms;

struct VertexOutput {
  @builtin(position) Position : vec4f,
  @location(0) Color : vec4f,
  @location(1) UV : vec2f,
  @location(2) Intensity: f32,
};

@vertex
fn vs_main(@builtin(vertex_index) vertexIndex : u32, @builtin(instance_index) instanceIndex : u32) -> VertexOutput {
  // Unpack Particle Data (Stride = 8 floats)
  // [x, y, r, g, b, charge, irruption, size]
  let idx = instanceIndex * 8u;
  let px = particleData[idx + 0u];
  let py = particleData[idx + 1u];
  let r = particleData[idx + 2u];
  let g = particleData[idx + 3u];
  let b = particleData[idx + 4u];
  let charge = particleData[idx + 5u];
  let irruption = particleData[idx + 6u];
  let size = particleData[idx + 7u];

  // Generate Quad from Vertex Index (0-5)
  // 0: -1,-1 | 1: 1,-1 | 2: -1, 1
  // 3: -1, 1 | 4: 1,-1 | 5: 1, 1
  var pos = vec2f(0.0, 0.0);
  var uv = vec2f(0.0, 0.0);
  let vID = vertexIndex % 6u;
  
  if (vID == 0u) { pos = vec2f(-1.0, -1.0); uv = vec2f(0.0, 0.0); }
  else if (vID == 1u) { pos = vec2f(1.0, -1.0); uv = vec2f(1.0, 0.0); }
  else if (vID == 2u) { pos = vec2f(-1.0, 1.0); uv = vec2f(0.0, 1.0); }
  else if (vID == 3u) { pos = vec2f(-1.0, 1.0); uv = vec2f(0.0, 1.0); }
  else if (vID == 4u) { pos = vec2f(1.0, -1.0); uv = vec2f(1.0, 0.0); }
  else if (vID == 5u) { pos = vec2f(1.0, 1.0); uv = vec2f(1.0, 1.0); }

  // World Space Transformation
  let worldPos = vec2f(px, py) + (pos * size * 2.0); // Size multiplier
  
  // View Space Transformation
  // (worldPos - camPos) * zoom -> Screen Space centered at (0,0)
  // WebGPU Clip Space is [-1, 1], Y-up (or Y-down depending on setup, usually Y-up).
  // Standard HTML Canvas is Y-down. To match, we flip Y in projection.
  let screenPos = (worldPos - config.offset) * config.zoom;
  
  // Normalize to Clip Space
  let ndcX = (screenPos.x / (config.resolution.x * 0.5));
  let ndcY = -(screenPos.y / (config.resolution.y * 0.5)); // Flip Y for Web coords

  return VertexOutput(
    vec4f(ndcX, ndcY, 0.0, 1.0), 
    vec4f(r, g, b, irruption), 
    uv,
    charge
  );
}

@fragment
fn fs_main(in: VertexOutput) -> @location(0) vec4f {
  // Soft Circle SDF
  let dist = distance(in.UV, vec2f(0.5, 0.5));
  let alpha = smoothstep(0.5, 0.0, dist);

  // Pulse effect based on charge
  let pulse = 0.8 + 0.2 * sin(config.time * 5.0 + in.Intensity * 10.0);
  
  // Irruption Color Shift (Mental Causation visualized as Magenta shift)
  let baseColor = in.Color.rgb;
  let irruptionColor = vec3f(1.0, 0.0, 0.8);
  let finalColor = mix(baseColor, irruptionColor, clamp(in.Color.w * 0.8, 0.0, 1.0));

  let glow = pow(alpha, 2.0) * in.Intensity * 1.5 * pulse;
  let core = smoothstep(0.4, 0.0, dist);

  let outputColor = finalColor * (core + glow);
  
  // Pre-multiply alpha roughly for additive-like blending
  return vec4f(outputColor, alpha * (0.2 + in.Intensity * 0.8)); 
}
`;

interface SimulationCanvasProps {
  botsRef: React.MutableRefObject<Xenobot[]>; 
  foodRef: React.MutableRefObject<Food[]>;
  width: number;
  height: number;
  groundY: number;
  camera: CameraState;
}

export const SimulationCanvas: React.FC<SimulationCanvasProps> = ({ botsRef, foodRef, width, height, groundY, camera }) => {
  const canvas2dRef = useRef<HTMLCanvasElement>(null);
  const canvasGpuRef = useRef<HTMLCanvasElement>(null);
  const deviceRef = useRef<GPUDevice | null>(null);
  const contextRef = useRef<GPUCanvasContext | null>(null);
  const pipelineRef = useRef<GPURenderPipeline | null>(null);
  const uniformBufferRef = useRef<GPUBuffer | null>(null);
  const bindGroupRef = useRef<GPUBindGroup | null>(null);
  
  // Use a ref to track if we successfully initialized WebGPU to fallback if needed
  const isWebGpuReady = useRef(false);

  const requestRef = useRef<number>(0);
  const startTimeRef = useRef<number>(Date.now());

  // --- WebGPU Initialization ---
  useEffect(() => {
    const initWebGPU = async () => {
      // Cast navigator to any to avoid TS error: Property 'gpu' does not exist on type 'Navigator'
      if (!(navigator as any).gpu) {
        console.warn("WebGPU not supported on this browser.");
        return;
      }

      const adapter = await (navigator as any).gpu.requestAdapter();
      if (!adapter) {
        console.warn("No WebGPU adapter found.");
        return;
      }

      const device = await adapter.requestDevice();
      deviceRef.current = device;

      const canvas = canvasGpuRef.current;
      if (!canvas) return;

      const context = canvas.getContext('webgpu') as any;
      if (!context) return;
      
      contextRef.current = context;
      const format = (navigator as any).gpu.getPreferredCanvasFormat();

      context.configure({
        device,
        format,
        alphaMode: 'premultiplied',
      });

      // Compile Shader
      const shaderModule = device.createShaderModule({
        code: WGSL_SHADER,
      });

      // Pipeline Layout
      const pipeline = device.createRenderPipeline({
        layout: 'auto',
        vertex: {
          module: shaderModule,
          entryPoint: 'vs_main',
        },
        fragment: {
          module: shaderModule,
          entryPoint: 'fs_main',
          targets: [{
            format,
            blend: {
              color: {
                srcFactor: 'src-alpha',
                dstFactor: 'one', // Additive blending for glow
                operation: 'add',
              },
              alpha: {
                srcFactor: 'src-alpha',
                dstFactor: 'one',
                operation: 'add',
              },
            },
          }],
        },
        primitive: {
          topology: 'triangle-list',
        },
      });
      pipelineRef.current = pipeline;

      // Create Uniform Buffer (Resolution, Offset, Zoom, Time) -> 6 floats -> 24 bytes -> align to 16 bytes -> 32 bytes minimum? 
      // Struct: vec2 (8), vec2 (8), f32 (4), f32 (4) -> 24 bytes. Round to 32 usually safe.
      const uniformBuffer = device.createBuffer({
        size: 32,
        usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
      });
      uniformBufferRef.current = uniformBuffer;

      isWebGpuReady.current = true;
    };

    initWebGPU().catch(console.error);

    return () => {
       // Cleanup if necessary (WebGPU objects are GC'd mostly)
       isWebGpuReady.current = false;
    };
  }, []);

  // --- Render Loop ---
  const render = () => {
    const bots = botsRef.current;
    const food = foodRef.current;

    // 1. Render 2D Overlay (Connections, UI elements that are strictly 2D vectors)
    const ctx = canvas2dRef.current?.getContext('2d');
    if (ctx) {
      ctx.clearRect(0, 0, width, height);
      ctx.save();
      
      const safeZoom = Math.max(0.1, Math.min(5.0, camera.zoom)) || 1.0;
      
      ctx.translate(width/2, height/2); 
      ctx.scale(safeZoom, safeZoom);
      ctx.translate(-camera.x, -camera.y);

      // Grid Rendering
      ctx.strokeStyle = 'rgba(0, 243, 255, 0.05)';
      ctx.lineWidth = 1;
      ctx.beginPath();
      const startX = Math.floor((camera.x - width/2/safeZoom) / 100) * 100 - 200;
      const endX = Math.ceil((camera.x + width/2/safeZoom) / 100) * 100 + 200;
      const startY = Math.floor((camera.y - height/2/safeZoom) / 100) * 100 - 200;
      const endY = Math.ceil((camera.y + height/2/safeZoom) / 100) * 100 + 200;

      for (let x = startX; x < endX; x += 100) { ctx.moveTo(x, startY); ctx.lineTo(x, endY); }
      for (let y = startY; y < endY; y += 100) { ctx.moveTo(startX, y); ctx.lineTo(endX, y); }
      ctx.stroke();

      // Ground Line
      if (groundY < endY && groundY > startY) {
          ctx.strokeStyle = '#00f3ff';
          ctx.lineWidth = 4;
          ctx.shadowColor = '#00f3ff';
          ctx.shadowBlur = 10; 
          ctx.beginPath();
          ctx.moveTo(startX - 1000, groundY);
          ctx.lineTo(endX + 1000, groundY);
          ctx.stroke();
          ctx.shadowBlur = 0;
      }
      
      // Render Connections (Springs) - keep in 2D for crisp lines
      const botCount = bots?.length || 0;
      for (let i = 0; i < botCount; i++) {
        const bot = bots[i];
        if (bot.isDead) continue;
        
        // Absorption Rings
        if (bot.absorption > 0.1) {
            const com = bot.centerOfMass;
            ctx.beginPath();
            ctx.arc(com.x, com.y, 40 * bot.absorption, 0, Math.PI * 2);
            ctx.strokeStyle = `rgba(0, 255, 200, ${bot.absorption * 0.8})`;
            ctx.lineWidth = 2;
            ctx.stroke();
        }

        const springs = bot.springs;
        const particles = bot.particles;
        for (const s of springs) {
            const p1 = particles[s.p1];
            const p2 = particles[s.p2];
            if (!p1 || !p2) continue;
            
            // Skip rendering if off screen (simple cull)
            // (Omitted for brevity, but recommended for perf)

            ctx.beginPath();
            ctx.moveTo(p1.renderPos.x, p1.renderPos.y);
            ctx.lineTo(p2.renderPos.x, p2.renderPos.y);
            
            if (s.isMuscle) {
               // Muscle visual logic
               const dist = Math.hypot(p1.renderPos.x - p2.renderPos.x, p1.renderPos.y - p2.renderPos.y);
               const strain = Math.abs(dist - s.currentRestLength) / (s.currentRestLength || 1);
               const intensity = Math.min(1.0, strain * 4.0 + bot.irruption * 0.5); 
               const g = Math.max(0, 80 - bot.irruption * 80);
               const b = Math.max(100, 100 - bot.irruption * 100);
               ctx.strokeStyle = `rgba(255, ${g}, ${b}, ${0.2 + intensity * 0.6})`;
               ctx.lineWidth = Math.min(4, 1.5 + intensity * 2.5);
            } else {
               // Structural visual logic
               ctx.strokeStyle = `rgba(255, 255, 255, 0.08)`;
               ctx.lineWidth = 0.8;
            }
            ctx.stroke();
        }
      }
      ctx.restore();
    }

    // 2. Render Particles via WebGPU
    if (isWebGpuReady.current && deviceRef.current && contextRef.current && pipelineRef.current && uniformBufferRef.current) {
        const device = deviceRef.current;
        const context = contextRef.current;
        const pipeline = pipelineRef.current;
        
        // 2a. Prepare Data (SoA Layout for WASM/GPU)
        const particleData = flattenSimulationData(bots || [], food || []);
        const particleCount = particleData.length / 8; // 8 floats per particle

        // 2b. Upload Uniforms
        const time = (Date.now() - startTimeRef.current) / 1000;
        const uniforms = new Float32Array([
            width, height,     // Resolution
            camera.x, camera.y,// Offset
            camera.zoom,       // Zoom
            time,              // Time
            0, 0               // Padding
        ]);
        device.queue.writeBuffer(uniformBufferRef.current, 0, uniforms);

        // 2c. Create/Update Particle Storage Buffer
        // In a real app, you'd reuse a large buffer and only resize if needed.
        // For this demo, creating a new buffer every frame is acceptable for < 5000 particles,
        // but ideally mappedAtCreation or writeBuffer on a persistent buffer is better.
        const particleBuffer = device.createBuffer({
            size: Math.max(particleData.byteLength, 16), // Min size
            usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
            mappedAtCreation: true,
        });
        new Float32Array(particleBuffer.getMappedRange()).set(particleData);
        particleBuffer.unmap();

        // 2d. Create Bind Group
        // Must match pipeline layout
        const bindGroup = device.createBindGroup({
            layout: pipeline.getBindGroupLayout(0),
            entries: [
                { binding: 0, resource: { buffer: particleBuffer } },
                { binding: 1, resource: { buffer: uniformBufferRef.current } },
            ],
        });

        // 2e. Encode Commands
        const commandEncoder = device.createCommandEncoder();
        const textureView = context.getCurrentTexture().createView();
        
        const renderPassDescriptor: GPURenderPassDescriptor = {
            colorAttachments: [{
                view: textureView,
                clearValue: { r: 0.0, g: 0.0, b: 0.0, a: 0.0 },
                loadOp: 'clear',
                storeOp: 'store',
            }],
        };

        const passEncoder = commandEncoder.beginRenderPass(renderPassDescriptor);
        passEncoder.setPipeline(pipeline);
        passEncoder.setBindGroup(0, bindGroup);
        // Draw 6 vertices (1 quad) per instance (particle)
        passEncoder.draw(6, particleCount); 
        passEncoder.end();

        device.queue.submit([commandEncoder.finish()]);
    }

    requestRef.current = requestAnimationFrame(render);
  };

  useLayoutEffect(() => {
    requestRef.current = requestAnimationFrame(render);
    return () => cancelAnimationFrame(requestRef.current);
  }, [width, height, groundY, camera]); 

  return (
    <div className="absolute inset-0 z-0 overflow-hidden" 
         style={{ 
             width, 
             height, 
             background: 'linear-gradient(to bottom, #020617 -50%, #0f172a 50%, #020617 150%)'
         }}>
       <canvas 
          ref={canvasGpuRef}
          width={width}
          height={height}
          className="absolute inset-0 z-0 pointer-events-none mix-blend-screen"
       />
       <canvas 
          ref={canvas2dRef}
          width={width}
          height={height}
          className="absolute inset-0 z-10"
       />
       
       <div className="absolute top-4 right-4 z-20 pointer-events-none flex flex-col gap-1 text-[10px] text-neon-cyan font-mono opacity-60">
          <div>ENV: FLUIDIC_MEDIUM</div>
          <div>RENDER: WEBGPU_COMPUTE</div>
          <div>CAM_X: {camera.x.toFixed(0)}</div>
          <div>CAM_Y: {camera.y.toFixed(0)}</div>
          <div>ZOOM:  {camera.zoom.toFixed(2)}x</div>
       </div>
    </div>
  );
};