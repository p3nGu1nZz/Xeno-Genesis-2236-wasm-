
// Procedural Audio Service using Web Audio API
// Generates sci-fi ambience and biological interface sounds without external assets.

class AudioService {
    private ctx: AudioContext | null = null;
    private masterGain: GainNode | null = null;
    private ambientOscillators: OscillatorNode[] = [];
    private isMuted: boolean = false;
    private isInitialized: boolean = false;

    constructor() {
        // Lazy init in start() to comply with browser autoplay policies
    }

    init() {
        if (this.isInitialized) return;
        
        try {
            const CtxClass = window.AudioContext || (window as any).webkitAudioContext;
            this.ctx = new CtxClass();
            this.masterGain = this.ctx!.createGain();
            this.masterGain.gain.value = 0.3; // Default volume
            this.masterGain.connect(this.ctx!.destination);
            this.isInitialized = true;
        } catch (e) {
            console.warn("AudioContext not supported", e);
        }
    }

    startAmbience() {
        if (!this.ctx || !this.masterGain) this.init();
        if (!this.ctx || this.ambientOscillators.length > 0) return;

        // Create a Sci-Fi Drone Chord (Cluster of Sine/Saw waves)
        const freqs = [55, 110.0, 112.0, 164.81]; // Low A, slightly detuned As, E
        
        freqs.forEach((f, i) => {
            const osc = this.ctx!.createOscillator();
            osc.type = i === 0 ? 'sine' : 'triangle';
            osc.frequency.value = f;

            const gain = this.ctx!.createGain();
            gain.gain.value = 0.05;

            // Lowpass filter to make it "underwater" / "fluidic"
            const filter = this.ctx!.createBiquadFilter();
            filter.type = 'lowpass';
            filter.frequency.value = 400 + Math.random() * 200;
            filter.Q.value = 1;

            // LFO for movement
            const lfo = this.ctx!.createOscillator();
            lfo.type = 'sine';
            lfo.frequency.value = 0.1 + Math.random() * 0.1;
            const lfoGain = this.ctx!.createGain();
            lfoGain.gain.value = 200; // Filter modulation depth

            lfo.connect(lfoGain);
            lfoGain.connect(filter.frequency);
            
            osc.connect(filter);
            filter.connect(gain);
            gain.connect(this.masterGain!);
            
            osc.start();
            lfo.start();
            
            this.ambientOscillators.push(osc);
            this.ambientOscillators.push(lfo); 
        });
    }

    stopAmbience() {
        this.ambientOscillators.forEach(osc => {
            try { osc.stop(); } catch(e) {}
        });
        this.ambientOscillators = [];
    }

    triggerPulse(intensity: number = 0.5) {
        if (!this.ctx || !this.masterGain || this.isMuted) return;

        const osc = this.ctx.createOscillator();
        const gain = this.ctx.createGain();
        
        osc.type = 'sine';
        osc.frequency.setValueAtTime(800, this.ctx.currentTime);
        osc.frequency.exponentialRampToValueAtTime(100, this.ctx.currentTime + 0.15);

        gain.gain.setValueAtTime(intensity * 0.2, this.ctx.currentTime);
        gain.gain.exponentialRampToValueAtTime(0.01, this.ctx.currentTime + 0.15);

        osc.connect(gain);
        gain.connect(this.masterGain);

        osc.start();
        osc.stop(this.ctx.currentTime + 0.2);
    }

    triggerEvolutionSound() {
        if (!this.ctx || !this.masterGain || this.isMuted) return;
        
        // Ethereal sweep
        const osc = this.ctx.createOscillator();
        const gain = this.ctx.createGain();
        
        osc.type = 'triangle';
        osc.frequency.setValueAtTime(220, this.ctx.currentTime);
        osc.frequency.linearRampToValueAtTime(880, this.ctx.currentTime + 1.0);
        
        gain.gain.setValueAtTime(0, this.ctx.currentTime);
        gain.gain.linearRampToValueAtTime(0.2, this.ctx.currentTime + 0.5);
        gain.gain.linearRampToValueAtTime(0, this.ctx.currentTime + 1.5);

        // Reverb-ish effect via delay (simple implementation)
        const delay = this.ctx.createDelay();
        delay.delayTime.value = 0.2;
        const delayFeedback = this.ctx.createGain();
        delayFeedback.gain.value = 0.4;
        
        delay.connect(delayFeedback);
        delayFeedback.connect(delay);
        
        osc.connect(gain);
        gain.connect(this.masterGain);
        gain.connect(delay);
        delay.connect(this.masterGain);

        osc.start();
        osc.stop(this.ctx.currentTime + 2.0);
    }

    toggleMute() {
        this.isMuted = !this.isMuted;
        if (this.masterGain) {
            this.masterGain.gain.setTargetAtTime(this.isMuted ? 0 : 0.3, this.ctx!.currentTime, 0.1);
        }
        return this.isMuted;
    }

    resume() {
        if (this.ctx && this.ctx.state === 'suspended') {
            this.ctx.resume();
        }
    }
}

export const audioService = new AudioService();
