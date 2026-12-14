// SPDX-License-Identifier: GPL-3.0-only
// The SNES sound module (the S-SMP), as far as a snapshot of it (.spc)
// needs one: the SPC700 with every instruction, its flags and cycle counts,
// 64 KB of RAM, the three timers (T0 and T1 at 8 kHz, T2 at 64 kHz),
// CONTROL and TEST, the four CPU I/O ports and the IPL ROM area.
//
// The S-DSP is not emulated: its 128 registers are a store reached through
// $F2/$F3, and every write is handed to onDsp(register, value, cycle). The
// ports $F4-$F7 read what the SNES's main CPU last wrote (the values saved
// in the snapshot); what the SPC700 writes to them goes nowhere. The IPL ROM
// is a stand-in of a few bytes (an idle loop and the reset vector), not
// Nintendo's boot code: a snapshot's sound driver never needs it. Accesses
// happen on the cycle their instruction starts; dummy reads are not made.

export const SPC_CLOCK = 1024000;                      // SPC700 cycles a second
export const SPC_N = 0x80, SPC_V = 0x40, SPC_P = 0x20, SPC_B = 0x10, SPC_H = 0x08, SPC_I = 0x04, SPC_Z = 0x02, SPC_C = 0x01;
// base cycles; relative branches take two more when taken
export const SPC_CYCLES = [
  2, 8, 4, 5, 3, 4, 3, 6, 2, 6, 5, 4, 5, 4, 6, 8,
  2, 8, 4, 5, 4, 5, 5, 6, 5, 5, 6, 5, 2, 2, 4, 6,
  2, 8, 4, 5, 3, 4, 3, 6, 2, 6, 5, 4, 5, 4, 5, 4,
  2, 8, 4, 5, 4, 5, 5, 6, 5, 5, 6, 5, 2, 2, 3, 8,
  2, 8, 4, 5, 3, 4, 3, 6, 2, 6, 4, 4, 5, 4, 6, 6,
  2, 8, 4, 5, 4, 5, 5, 6, 5, 5, 4, 5, 2, 2, 4, 3,
  2, 8, 4, 5, 3, 4, 3, 6, 2, 6, 4, 4, 5, 4, 5, 5,
  2, 8, 4, 5, 4, 5, 5, 6, 5, 5, 5, 5, 2, 2, 3, 6,
  2, 8, 4, 5, 3, 4, 3, 6, 2, 6, 5, 4, 5, 2, 4, 5,
  2, 8, 4, 5, 4, 5, 5, 6, 5, 5, 5, 5, 2, 2, 12, 5,
  3, 8, 4, 5, 3, 4, 3, 6, 2, 6, 4, 4, 5, 2, 4, 4,
  2, 8, 4, 5, 4, 5, 5, 6, 5, 5, 5, 5, 2, 2, 3, 4,
  3, 8, 4, 5, 4, 5, 4, 7, 2, 5, 6, 4, 5, 2, 4, 9,
  2, 8, 4, 5, 5, 6, 6, 7, 4, 5, 5, 5, 2, 2, 6, 3,
  2, 8, 4, 5, 3, 4, 3, 6, 2, 4, 5, 3, 4, 3, 4, 3,
  2, 8, 4, 5, 4, 5, 5, 6, 3, 4, 5, 4, 2, 2, 4, 3];
// the stand-in IPL ROM at $FFC0: BRA to itself, and the reset vector pointing there
export const SPC_IPL = (() => { const r = new Uint8Array(64); r[0] = 0x2F; r[1] = 0xFE; r[62] = 0xC0; r[63] = 0xFF; return r; })();

export class Spc700 {
  constructor(onDsp = null) {
    this.ram = new Uint8Array(0x10000); this.dsp = new Uint8Array(128);
    this.a = 0; this.x = 0; this.y = 0; this.sp = 0xEF; this.psw = SPC_Z; this.pc = 0xFFC0;
    this.cyc = 0; this.extra = 0;
    this.stopped = -1;                                 // the address of a SLEEP or STOP met (the processor halts)
    this.control = 0x80; this.test = 0x0A; this.dspAddr = 0;
    this.ports = new Uint8Array(4);                    // what the main CPU wrote: $F4-$F7 read these
    this.out = new Uint8Array(4);                      // what the SPC700 wrote to them
    // stage 1 divides the clock by div; stage 2 counts to target (0: 256) and steps the 4-bit out
    this.timers = [128, 128, 16].map((div) => ({ div, target: 0, count: 0, out: 0, synced: 0, reads: 0 }));
    this.onDsp = onDsp;
  }

  // ---- timers, brought up to date when touched
  timerSync(i) {
    const t = this.timers[i], now = Math.floor(this.cyc / t.div);
    let n = now - t.synced;
    t.synced = now;
    if (!((this.control >> i) & 1) || n <= 0) return;
    const T = t.target || 256;
    let c = t.count;
    if (c >= T) {                                      // a target set below the count: round through 256 first
      if (n < 256 - c) { t.count = c + n; return; }
      n -= 256 - c; c = 0;
    }
    t.out = (t.out + Math.floor((c + n) / T)) & 15;
    t.count = (c + n) % T;
  }
  // ---- memory
  rd(a) {
    if (a >= 0xF0 && a <= 0xFF) return this.io(a);
    if (a >= 0xFFC0 && this.control & 0x80) return SPC_IPL[a - 0xFFC0];
    return this.ram[a];
  }
  io(a) {
    switch (a) {
      case 0xF2: return this.dspAddr;
      case 0xF3: return this.dsp[this.dspAddr & 0x7F];
      case 0xF4: case 0xF5: case 0xF6: case 0xF7: return this.ports[a - 0xF4];
      case 0xF8: case 0xF9: return this.ram[a];
      case 0xFD: case 0xFE: case 0xFF: {
        const i = a - 0xFD, t = this.timers[i];
        this.timerSync(i);
        const v = t.out;
        t.out = 0; t.reads++;
        return v;
      }
      default: return 0;                               // TEST, CONTROL and the timer targets read as 0
    }
  }
  wr(a, v) {
    this.ram[a] = v;                                   // the RAM under the registers and the IPL ROM is written too
    if (a < 0xF0 || a > 0xFF) return;
    switch (a) {
      case 0xF0: this.test = v; break;
      case 0xF1:
        for (let i = 0; i < 3; i++) {
          this.timerSync(i);
          if ((v >> i) & 1 && !((this.control >> i) & 1)) { this.timers[i].count = 0; this.timers[i].out = 0; }
        }
        if (v & 0x10) { this.ports[0] = 0; this.ports[1] = 0; }
        if (v & 0x20) { this.ports[2] = 0; this.ports[3] = 0; }
        this.control = v;
        break;
      case 0xF2: this.dspAddr = v; break;
      case 0xF3: if (this.dspAddr < 0x80) this.dspWrite(this.dspAddr, v); break;
      case 0xF4: case 0xF5: case 0xF6: case 0xF7: this.out[a - 0xF4] = v; break;
      case 0xFA: case 0xFB: case 0xFC: this.timerSync(a - 0xFA); this.timers[a - 0xFA].target = v; break;
      default: break;
    }
  }
  dspWrite(r, v) {
    this.dsp[r] = r === 0x7C ? 0 : v;                  // a write to ENDX clears it
    if (this.onDsp) this.onDsp(r, v, this.cyc);
  }

  // ---- operands
  imm() { const v = this.rd(this.pc); this.pc = (this.pc + 1) & 0xFFFF; return v; }
  abs() { const lo = this.imm(); return lo | this.imm() << 8; }
  dp(d) { return (this.psw & SPC_P ? 0x100 : 0) | (d & 0xFF); }
  rdw(d) { return this.rd(this.dp(d)) | this.rd(this.dp(d + 1)) << 8; }   // a word in the direct page, wrapping within it
  idx(d) { return this.rdw(d); }
  push(v) { this.ram[0x100 | this.sp] = v & 0xFF; this.sp = (this.sp - 1) & 0xFF; }
  pull() { this.sp = (this.sp + 1) & 0xFF; return this.ram[0x100 | this.sp]; }
  pushPc() { this.push(this.pc >> 8); this.push(this.pc); }
  nz(v) { this.psw = (this.psw & ~(SPC_N | SPC_Z)) | (v & 0x80) | (v ? 0 : SPC_Z); return v; }
  nz16(v) { this.psw = (this.psw & ~(SPC_N | SPC_Z)) | (v & 0x8000 ? SPC_N : 0) | (v ? 0 : SPC_Z); return v; }
  br(taken) {
    const r = this.imm();
    if (taken) { this.pc = (this.pc + ((r << 24) >> 24)) & 0xFFFF; this.extra += 2; }
  }
  // a m.b operand: 13-bit address, 3-bit bit number
  mbit() { const w = this.abs(); return [w & 0x1FFF, w >> 13]; }

  // ---- arithmetic
  adc(a, b) {
    const r = a + b + (this.psw & SPC_C);
    this.psw = (this.psw & ~(SPC_V | SPC_H | SPC_C)) | (r > 0xFF ? SPC_C : 0) | ((a ^ b ^ r) & 0x10 ? SPC_H : 0) |
      (~(a ^ b) & (a ^ r) & 0x80 ? SPC_V : 0);
    return this.nz(r & 0xFF);
  }
  cmp(a, b) {
    const r = a - b;
    this.psw = (this.psw & ~SPC_C) | (r >= 0 ? SPC_C : 0);
    this.nz(r & 0xFF);
  }
  alu(g, a, b) {
    switch (g) {
      case 0: return this.nz(a | b);
      case 1: return this.nz(a & b);
      case 2: return this.nz(a ^ b);
      case 3: this.cmp(a, b); return a;
      case 4: return this.adc(a, b);
      default: return this.adc(a, ~b & 0xFF);         // SBC
    }
  }
  shift(k, v) {
    let r;
    switch (k) {
      case 0: r = (v << 1) & 0xFF; this.psw = (this.psw & ~SPC_C) | (v >> 7); break;                       // ASL
      case 1: r = ((v << 1) | (this.psw & SPC_C)) & 0xFF; this.psw = (this.psw & ~SPC_C) | (v >> 7); break;  // ROL
      case 2: r = v >> 1; this.psw = (this.psw & ~SPC_C) | (v & 1); break;                                  // LSR
      case 3: r = (v >> 1) | ((this.psw & SPC_C) << 7); this.psw = (this.psw & ~SPC_C) | (v & 1); break;    // ROR
      case 4: r = (v - 1) & 0xFF; break;                                                                    // DEC
      default: r = (v + 1) & 0xFF; break;                                                                   // INC
    }
    return this.nz(r);
  }
  // ADDW, and SUBW as ADDW of the negated word
  addw(w, sub) {
    const ya = this.y << 8 | this.a, d = sub ? (w ^ 0xFFFF) + 1 : w, r = ya + d;
    this.psw = (this.psw & ~(SPC_V | SPC_H | SPC_C)) | (r > 0xFFFF ? SPC_C : 0) | ((ya ^ d ^ r) & 0x1000 ? SPC_H : 0) |
      (~(ya ^ d) & (ya ^ r) & 0x8000 ? SPC_V : 0);
    this.nz16(r & 0xFFFF);
    this.a = r & 0xFF; this.y = (r >> 8) & 0xFF;
  }

  // ---- one instruction
  step() {
    const pc0 = this.pc, op = this.imm();
    this.extra = 0;
    let ad, v, w;
    switch (op) {
      case 0x00: break;                                                        // NOP
      case 0x20: this.psw &= ~SPC_P; break;                                    // CLRP
      case 0x40: this.psw |= SPC_P; break;                                     // SETP
      case 0x60: this.psw &= ~SPC_C; break;                                    // CLRC
      case 0x80: this.psw |= SPC_C; break;                                     // SETC
      case 0xA0: this.psw |= SPC_I; break;                                     // EI
      case 0xC0: this.psw &= ~SPC_I; break;                                    // DI
      case 0xE0: this.psw &= ~(SPC_V | SPC_H); break;                          // CLRV
      case 0x10: this.br(!(this.psw & SPC_N)); break;                          // BPL
      case 0x30: this.br(this.psw & SPC_N); break;                             // BMI
      case 0x50: this.br(!(this.psw & SPC_V)); break;                          // BVC
      case 0x70: this.br(this.psw & SPC_V); break;                             // BVS
      case 0x90: this.br(!(this.psw & SPC_C)); break;                          // BCC
      case 0xB0: this.br(this.psw & SPC_C); break;                             // BCS
      case 0xD0: this.br(!(this.psw & SPC_Z)); break;                          // BNE
      case 0xF0: this.br(this.psw & SPC_Z); break;                             // BEQ
      case 0x2F: this.br(true); this.extra = 0; break;                         // BRA (4 cycles always)
      // bit operations on m.b
      case 0x0A: case 0x2A: case 0x4A: case 0x6A: case 0x8A: case 0xAA: {
        const [a, b] = this.mbit(), bit = (this.rd(a) >> b) & 1, c = this.psw & SPC_C;
        const n = op === 0x0A ? c | bit : op === 0x2A ? c | (bit ^ 1) : op === 0x4A ? c & bit : op === 0x6A ? c & (bit ^ 1) : op === 0x8A ? c ^ bit : bit;
        this.psw = (this.psw & ~SPC_C) | n;
        break;
      }
      case 0xCA: { const [a, b] = this.mbit(); this.wr(a, (this.rd(a) & ~(1 << b)) | ((this.psw & SPC_C) << b)); break; }   // MOV1 m.b,C
      case 0xEA: { const [a, b] = this.mbit(); this.wr(a, this.rd(a) ^ (1 << b)); break; }                                  // NOT1 m.b
      // words
      case 0x1A: case 0x3A: {                                                  // DECW, INCW
        const d = this.imm();
        w = (this.rdw(d) + (op === 0x3A ? 1 : -1)) & 0xFFFF;
        this.wr(this.dp(d), w & 0xFF); this.wr(this.dp(d + 1), w >> 8);
        this.nz16(w);
        break;
      }
      case 0x5A: { w = this.rdw(this.imm()); const ya = this.y << 8 | this.a; this.psw = (this.psw & ~SPC_C) | (ya >= w ? SPC_C : 0); this.nz16((ya - w) & 0xFFFF); break; }   // CMPW
      case 0x7A: this.addw(this.rdw(this.imm()), false); break;                // ADDW
      case 0x9A: this.addw(this.rdw(this.imm()), true); break;                 // SUBW
      case 0xBA: w = this.nz16(this.rdw(this.imm())); this.a = w & 0xFF; this.y = w >> 8; break;   // MOVW YA,d
      case 0xDA: { const d = this.imm(); this.wr(this.dp(d), this.a); this.wr(this.dp(d + 1), this.y); break; }   // MOVW d,YA
      case 0xFA: v = this.rd(this.dp(this.imm())); this.wr(this.dp(this.imm()), v); break;      // MOV dd,ds
      // stack and registers
      case 0x0D: this.push(this.psw); break;
      case 0x2D: this.push(this.a); break;
      case 0x4D: this.push(this.x); break;
      case 0x6D: this.push(this.y); break;
      case 0x8E: this.psw = this.pull(); break;
      case 0xAE: this.a = this.pull(); break;
      case 0xCE: this.x = this.pull(); break;
      case 0xEE: this.y = this.pull(); break;
      case 0x8D: this.y = this.nz(this.imm()); break;                          // MOV Y,#i
      case 0xCD: this.x = this.nz(this.imm()); break;                          // MOV X,#i
      case 0xAD: this.cmp(this.y, this.imm()); break;                          // CMP Y,#i
      case 0xC8: this.cmp(this.x, this.imm()); break;                          // CMP X,#i
      case 0x1E: this.cmp(this.x, this.rd(this.abs())); break;                 // CMP X,!a
      case 0x3E: this.cmp(this.x, this.rd(this.dp(this.imm()))); break;        // CMP X,d
      case 0x5E: this.cmp(this.y, this.rd(this.abs())); break;                 // CMP Y,!a
      case 0x7E: this.cmp(this.y, this.rd(this.dp(this.imm()))); break;        // CMP Y,d
      case 0xED: this.psw ^= SPC_C; break;                                     // NOTC
      case 0x1D: this.x = this.nz((this.x - 1) & 0xFF); break;                 // DEC X
      case 0x3D: this.x = this.nz((this.x + 1) & 0xFF); break;                 // INC X
      case 0xDC: this.y = this.nz((this.y - 1) & 0xFF); break;                 // DEC Y
      case 0xFC: this.y = this.nz((this.y + 1) & 0xFF); break;                 // INC Y
      case 0x5D: this.x = this.nz(this.a); break;                              // MOV X,A
      case 0x7D: this.a = this.nz(this.x); break;                              // MOV A,X
      case 0x9D: this.x = this.nz(this.sp); break;                             // MOV X,SP
      case 0xBD: this.sp = this.x; break;                                      // MOV SP,X
      case 0xDD: this.a = this.nz(this.y); break;                              // MOV A,Y
      case 0xFD: this.y = this.nz(this.a); break;                              // MOV Y,A
      // test-and-set, compare and branch
      case 0x0E: case 0x4E: ad = this.abs(); v = this.rd(ad); this.nz((this.a - v) & 0xFF); this.wr(ad, op === 0x0E ? v | this.a : v & ~this.a); break;   // TSET1, TCLR1
      case 0x2E: v = this.rd(this.dp(this.imm())); this.br(this.a !== v); break;             // CBNE d,r
      case 0xDE: v = this.rd(this.dp(this.imm() + this.x)); this.br(this.a !== v); break;    // CBNE d+X,r
      case 0x6E: ad = this.dp(this.imm()); v = (this.rd(ad) - 1) & 0xFF; this.wr(ad, v); this.br(v !== 0); break;   // DBNZ d,r
      case 0xFE: this.y = (this.y - 1) & 0xFF; this.br(this.y !== 0); break;                 // DBNZ Y,r
      // multiply, divide, decimal
      case 0xCF: w = this.y * this.a; this.a = w & 0xFF; this.y = w >> 8; this.nz(this.y); break;   // MUL YA
      case 0x9E: {                                                             // DIV YA,X
        const ya = this.y << 8 | this.a, x = this.x;
        this.psw = (this.psw & ~(SPC_V | SPC_H)) | (this.y >= x ? SPC_V : 0) | ((this.y & 15) >= (x & 15) ? SPC_H : 0);
        let a, y;
        if (this.y < x * 2) { a = Math.floor(ya / x); y = ya - a * x; }
        else { a = 255 - Math.floor((ya - x * 0x200) / (256 - x)); y = x + (ya - x * 0x200) % (256 - x); }
        this.a = this.nz(a & 0xFF); this.y = y & 0xFF;
        break;
      }
      case 0x9F: this.a = this.nz(((this.a >> 4) | (this.a << 4)) & 0xFF); break;           // XCN
      case 0xDF: {                                                             // DAA
        let a = this.a;
        if (this.psw & SPC_C || a > 0x99) { a += 0x60; this.psw |= SPC_C; }
        if (this.psw & SPC_H || (a & 15) > 9) a += 6;
        this.a = this.nz(a & 0xFF);
        break;
      }
      case 0xBE: {                                                             // DAS
        let a = this.a;
        if (!(this.psw & SPC_C) || a > 0x99) { a -= 0x60; this.psw &= ~SPC_C; }
        if (!(this.psw & SPC_H) || (a & 15) > 9) a -= 6;
        this.a = this.nz(a & 0xFF);
        break;
      }
      // calls and jumps
      case 0x0F: this.pushPc(); this.push(this.psw); this.psw = (this.psw | SPC_B) & ~SPC_I; this.pc = this.rd(0xFFDE) | this.rd(0xFFDF) << 8; break;   // BRK
      case 0x3F: ad = this.abs(); this.pushPc(); this.pc = ad; break;          // CALL
      case 0x4F: ad = 0xFF00 | this.imm(); this.pushPc(); this.pc = ad; break; // PCALL
      case 0x6F: v = this.pull(); this.pc = v | this.pull() << 8; break;       // RET
      case 0x7F: this.psw = this.pull(); v = this.pull(); this.pc = v | this.pull() << 8; break;   // RETI
      case 0x5F: this.pc = this.abs(); break;                                  // JMP !a
      case 0x1F: ad = (this.abs() + this.x) & 0xFFFF; this.pc = this.rd(ad) | this.rd((ad + 1) & 0xFFFF) << 8; break;   // JMP [!a+X]
      case 0xEF: case 0xFF: this.stopped = pc0; this.pc = pc0; break;          // SLEEP, STOP
      // moves
      case 0x8F: v = this.imm(); this.wr(this.dp(this.imm()), v); break;      // MOV d,#i
      case 0xAF: this.wr(this.dp(this.x), this.a); this.x = (this.x + 1) & 0xFF; break;               // MOV (X)+,A
      case 0xBF: this.a = this.nz(this.rd(this.dp(this.x))); this.x = (this.x + 1) & 0xFF; break;     // MOV A,(X)+
      case 0xC4: this.wr(this.dp(this.imm()), this.a); break;
      case 0xC5: this.wr(this.abs(), this.a); break;
      case 0xC6: this.wr(this.dp(this.x), this.a); break;
      case 0xC7: this.wr(this.idx(this.imm() + this.x), this.a); break;
      case 0xC9: this.wr(this.abs(), this.x); break;
      case 0xCB: this.wr(this.dp(this.imm()), this.y); break;
      case 0xCC: this.wr(this.abs(), this.y); break;
      case 0xD4: this.wr(this.dp(this.imm() + this.x), this.a); break;
      case 0xD5: this.wr((this.abs() + this.x) & 0xFFFF, this.a); break;
      case 0xD6: this.wr((this.abs() + this.y) & 0xFFFF, this.a); break;
      case 0xD7: this.wr((this.idx(this.imm()) + this.y) & 0xFFFF, this.a); break;
      case 0xD8: this.wr(this.dp(this.imm()), this.x); break;
      case 0xD9: this.wr(this.dp(this.imm() + this.y), this.x); break;
      case 0xDB: this.wr(this.dp(this.imm() + this.x), this.y); break;
      case 0xE4: this.a = this.nz(this.rd(this.dp(this.imm()))); break;
      case 0xE5: this.a = this.nz(this.rd(this.abs())); break;
      case 0xE6: this.a = this.nz(this.rd(this.dp(this.x))); break;
      case 0xE7: this.a = this.nz(this.rd(this.idx(this.imm() + this.x))); break;
      case 0xE8: this.a = this.nz(this.imm()); break;
      case 0xE9: this.x = this.nz(this.rd(this.abs())); break;
      case 0xEB: this.y = this.nz(this.rd(this.dp(this.imm()))); break;
      case 0xEC: this.y = this.nz(this.rd(this.abs())); break;
      case 0xF4: this.a = this.nz(this.rd(this.dp(this.imm() + this.x))); break;
      case 0xF5: this.a = this.nz(this.rd((this.abs() + this.x) & 0xFFFF)); break;
      case 0xF6: this.a = this.nz(this.rd((this.abs() + this.y) & 0xFFFF)); break;
      case 0xF7: this.a = this.nz(this.rd((this.idx(this.imm()) + this.y) & 0xFFFF)); break;
      case 0xF8: this.x = this.nz(this.rd(this.dp(this.imm()))); break;
      case 0xF9: this.x = this.nz(this.rd(this.dp(this.imm() + this.y))); break;
      case 0xFB: this.y = this.nz(this.rd(this.dp(this.imm() + this.x))); break;
      default: {
        const lo = op & 15, hi = op >> 4;
        if (lo === 1) {                                                        // TCALL n
          this.pushPc();
          ad = 0xFFDE - 2 * hi;
          this.pc = this.rd(ad) | this.rd(ad + 1) << 8;
        } else if (lo === 2) {                                                 // SET1 / CLR1 d.b
          ad = this.dp(this.imm());
          this.wr(ad, hi & 1 ? this.rd(ad) & ~(1 << (op >> 5)) : this.rd(ad) | 1 << (op >> 5));
        } else if (lo === 3) {                                                 // BBS / BBC d.b,r
          v = (this.rd(this.dp(this.imm())) >> (op >> 5)) & 1;
          this.br(hi & 1 ? !v : v);
        } else if (op < 0xC0 && lo >= 4 && lo <= 9) {                          // OR AND EOR CMP ADC SBC
          const g = op >> 5, odd = hi & 1;
          if (lo === 8 && odd) {                                               // d,#i
            v = this.imm(); ad = this.dp(this.imm());
            w = this.alu(g, this.rd(ad), v); if (g !== 3) this.wr(ad, w);
          } else if (lo === 9) {                                               // dd,ds and (X),(Y)
            if (odd) { v = this.rd(this.dp(this.y)); ad = this.dp(this.x); }
            else { v = this.rd(this.dp(this.imm())); ad = this.dp(this.imm()); }
            w = this.alu(g, this.rd(ad), v); if (g !== 3) this.wr(ad, w);
          } else {
            switch (lo) {
              case 4: v = this.rd(this.dp(this.imm() + (odd ? this.x : 0))); break;
              case 5: v = this.rd((this.abs() + (odd ? this.x : 0)) & 0xFFFF); break;
              case 6: v = this.rd(odd ? (this.abs() + this.y) & 0xFFFF : this.dp(this.x)); break;
              case 7: v = this.rd(odd ? (this.idx(this.imm()) + this.y) & 0xFFFF : this.idx(this.imm() + this.x)); break;
              default: v = this.imm(); break;
            }
            this.a = this.alu(g, this.a, v);
          }
        } else if (op < 0xC0 && (lo === 0xB || lo === 0xC)) {                  // ASL ROL LSR ROR DEC INC
          const k = op >> 5, odd = hi & 1;
          if (lo === 0xC && odd) this.a = this.shift(k, this.a);
          else {
            ad = lo === 0xC ? this.abs() : this.dp(this.imm() + (odd ? this.x : 0));
            this.wr(ad, this.shift(k, this.rd(ad)));
          }
        }
        break;
      }
    }
    const c = SPC_CYCLES[op] + this.extra;
    this.cyc += c;
    return c;
  }

  // Run until cycle `until` (or the processor halts).
  run(until) {
    while (this.cyc < until) {
      if (this.stopped >= 0) { this.cyc = until; break; }
      this.step();
    }
  }
}
