// SPDX-License-Identifier: GPL-3.0-only
// The Game Boy's processor, the Sharp SM83 (LR35902): every opcode, the
// CB-prefixed ones too, with the chip's flags and cycle counts, HALT, and the
// five interrupts (vblank, LCD, timer, serial, joypad) through IE and IF.
// The eleven opcodes the chip does not have lock it up, as on the chip.
//
// It runs on a memory of read(address) and write(address, value); step()
// runs one instruction (or takes an interrupt) and returns its clock cycles
// (4.194304 MHz, four to a machine cycle).

export const SM83_Z = 0x80, SM83_N = 0x40, SM83_H = 0x20, SM83_C = 0x10;
export const SM83_LOCKS = [0xD3, 0xDB, 0xDD, 0xE3, 0xE4, 0xEB, 0xEC, 0xED, 0xF4, 0xFC, 0xFD];

export class Sm83 {
  constructor(read, write) {
    this.read = read; this.write = write;
    this.a = 0x01; this.f = 0xB0; this.b = 0x00; this.c = 0x13; this.d = 0x00; this.e = 0xD8; this.h = 0x01; this.l = 0x4D;
    this.sp = 0xFFFE; this.pc = 0x0100;                // as the boot ROM leaves them
    this.ime = false; this.eiNext = false; this.halted = false;
    this.ie = 0; this.iflag = 0;                       // $FFFF and $FF0F: the machine maps them here
    this.rstBase = 0;                                  // RST n goes to rstBase + n (a GBS file moves them to its load address)
    this.locked = 0;                                   // the opcode it locked up on (+1), 0 while running
  }
  fetch() { const v = this.read(this.pc); this.pc = (this.pc + 1) & 0xFFFF; return v; }
  fetch16() { const lo = this.fetch(); return lo | this.fetch() << 8; }
  push(v) { this.sp = (this.sp - 1) & 0xFFFF; this.write(this.sp, (v >> 8) & 0xFF); this.sp = (this.sp - 1) & 0xFFFF; this.write(this.sp, v & 0xFF); }
  pop() { const lo = this.read(this.sp); this.sp = (this.sp + 1) & 0xFFFF; const hi = this.read(this.sp); this.sp = (this.sp + 1) & 0xFFFF; return lo | hi << 8; }
  get hl() { return this.h << 8 | this.l; }
  set hl(v) { this.h = (v >> 8) & 0xFF; this.l = v & 0xFF; }
  // registers by their number in an opcode: B C D E H L (HL) A; pairs BC DE HL SP
  r8(i) { return i === 0 ? this.b : i === 1 ? this.c : i === 2 ? this.d : i === 3 ? this.e : i === 4 ? this.h : i === 5 ? this.l : i === 6 ? this.read(this.hl) : this.a; }
  set8(i, v) {
    v &= 0xFF;
    if (i === 0) this.b = v; else if (i === 1) this.c = v; else if (i === 2) this.d = v; else if (i === 3) this.e = v;
    else if (i === 4) this.h = v; else if (i === 5) this.l = v; else if (i === 6) this.write(this.hl, v); else this.a = v;
  }
  r16(k) { return k === 0 ? this.b << 8 | this.c : k === 1 ? this.d << 8 | this.e : k === 2 ? this.hl : this.sp; }
  set16(k, v) {
    v &= 0xFFFF;
    if (k === 0) { this.b = v >> 8; this.c = v & 0xFF; } else if (k === 1) { this.d = v >> 8; this.e = v & 0xFF; }
    else if (k === 2) this.hl = v; else this.sp = v;
  }
  cond(k) { return k === 0 ? !(this.f & SM83_Z) : k === 1 ? !!(this.f & SM83_Z) : k === 2 ? !(this.f & SM83_C) : !!(this.f & SM83_C); }
  // ADD ADC SUB SBC AND XOR OR CP
  alu(k, v) {
    const a = this.a, cin = (this.f >> 4) & 1;
    let r, f;
    if (k === 0 || k === 1) { const c = k ? cin : 0; r = a + v + c; f = ((a & 15) + (v & 15) + c > 15 ? SM83_H : 0) | (r > 255 ? SM83_C : 0); }
    else if (k === 2 || k === 3 || k === 7) { const c = k === 3 ? cin : 0; r = a - v - c; f = SM83_N | ((a & 15) - (v & 15) - c < 0 ? SM83_H : 0) | (r < 0 ? SM83_C : 0); }
    else if (k === 4) { r = a & v; f = SM83_H; } else if (k === 5) { r = a ^ v; f = 0; } else { r = a | v; f = 0; }
    r &= 0xFF;
    this.f = f | (r ? 0 : SM83_Z);
    if (k !== 7) this.a = r;
  }
  // RLC RRC RL RR SLA SRA SWAP SRL
  shift(k, v) {
    const cin = (this.f >> 4) & 1;
    let c = 0;
    if (k === 0) { c = v >> 7; v = (v << 1 | c) & 0xFF; } else if (k === 1) { c = v & 1; v = v >> 1 | c << 7; }
    else if (k === 2) { c = v >> 7; v = (v << 1 | cin) & 0xFF; } else if (k === 3) { c = v & 1; v = v >> 1 | cin << 7; }
    else if (k === 4) { c = v >> 7; v = (v << 1) & 0xFF; } else if (k === 5) { c = v & 1; v = v >> 1 | (v & 0x80); }
    else if (k === 6) v = (v & 15) << 4 | v >> 4; else { c = v & 1; v >>= 1; }
    this.f = (v ? 0 : SM83_Z) | (c ? SM83_C : 0);
    return v;
  }
  addSp() { const e = (this.fetch() << 24) >> 24, sp = this.sp; this.f = ((sp & 15) + (e & 15) > 15 ? SM83_H : 0) | ((sp & 0xFF) + (e & 0xFF) > 0xFF ? SM83_C : 0); return (sp + e) & 0xFFFF; }

  step() {
    const pending = this.ie & this.iflag & 0x1F;
    if (this.halted) { if (!pending) return 4; this.halted = false; }
    if (this.ime && pending) {                         // the lowest pending interrupt: vector $40 + 8 * bit
      const bit = 31 - Math.clz32(pending & -pending);
      this.iflag &= ~(1 << bit); this.ime = false; this.eiNext = false;
      this.push(this.pc); this.pc = 0x40 + 8 * bit;
      return 20;
    }
    if (this.locked) return 4;
    const ei = this.eiNext, op = this.fetch();
    this.eiNext = false;
    const cyc = this.exec(op);
    if (ei && op !== 0xF3) this.ime = true;            // EI takes effect after the next instruction
    return cyc;
  }
  exec(op) {
    if (op >= 0x40 && op < 0x80) {                     // LD r, r' (and HALT)
      if (op === 0x76) { this.halted = true; return 4; }
      const s = op & 7, d = (op >> 3) & 7;
      this.set8(d, this.r8(s));
      return s === 6 || d === 6 ? 8 : 4;
    }
    if (op >= 0x80 && op < 0xC0) { this.alu((op >> 3) & 7, this.r8(op & 7)); return (op & 7) === 6 ? 8 : 4; }
    if (op < 0x40) {
      const lo = op & 7, y = (op >> 3) & 7, k = y >> 1;
      if (lo === 4 || lo === 5) {                      // INC r, DEC r
        const v = (this.r8(y) + (lo === 4 ? 1 : -1)) & 0xFF;
        this.set8(y, v);
        this.f = (this.f & SM83_C) | (v ? 0 : SM83_Z) | (lo === 5 ? SM83_N : 0) | ((v & 15) === (lo === 4 ? 0 : 15) ? SM83_H : 0);
        return y === 6 ? 12 : 4;
      }
      if (lo === 6) { this.set8(y, this.fetch()); return y === 6 ? 12 : 8; }    // LD r, d8
      if ((op & 15) === 1) { this.set16(k, this.fetch16()); return 12; }      // LD rr, d16
      if ((op & 15) === 3) { this.set16(k, this.r16(k) + 1); return 8; }      // INC rr
      if ((op & 15) === 11) { this.set16(k, this.r16(k) - 1); return 8; }     // DEC rr
      if ((op & 15) === 9) {                           // ADD HL, rr
        const hl = this.hl, v = this.r16(k), r = hl + v;
        this.f = (this.f & SM83_Z) | ((hl & 0xFFF) + (v & 0xFFF) > 0xFFF ? SM83_H : 0) | (r > 0xFFFF ? SM83_C : 0);
        this.hl = r & 0xFFFF;
        return 8;
      }
      if ((op & 15) === 2 || (op & 15) === 10) {       // LD (BC) / (DE) / (HL+) / (HL-), A and back
        const hl = this.hl, at = k === 0 ? this.b << 8 | this.c : k === 1 ? this.d << 8 | this.e : hl;
        if (op & 8) this.a = this.read(at); else this.write(at, this.a);
        if (k === 2) this.hl = hl + 1; else if (k === 3) this.hl = hl - 1;
        return 8;
      }
      switch (op) {
        case 0x00: return 4;
        case 0x07: case 0x0F: case 0x17: case 0x1F:    // RLCA RRCA RLA RRA: as CB, but Z cleared
          this.a = this.shift(y, this.a); this.f &= SM83_C; return 4;
        case 0x08: { const at = this.fetch16(); this.write(at, this.sp & 0xFF); this.write((at + 1) & 0xFFFF, this.sp >> 8); return 20; }
        case 0x10: this.fetch(); return 4;             // STOP: nothing to stop here
        case 0x18: { const e = (this.fetch() << 24) >> 24; this.pc = (this.pc + e) & 0xFFFF; return 12; }
        case 0x20: case 0x28: case 0x30: case 0x38: {
          const e = (this.fetch() << 24) >> 24;
          if (!this.cond(y - 4)) return 8;
          this.pc = (this.pc + e) & 0xFFFF; return 12;
        }
        case 0x27: {                                   // DAA
          let a = this.a, c = this.f & SM83_C;
          if (!(this.f & SM83_N)) { if (c || a > 0x99) { a += 0x60; c = SM83_C; } if (this.f & SM83_H || (a & 15) > 9) a += 6; }
          else { if (c) a -= 0x60; if (this.f & SM83_H) a -= 6; }
          this.a = a & 0xFF; this.f = (this.a ? 0 : SM83_Z) | (this.f & SM83_N) | c;
          return 4;
        }
        case 0x2F: this.a ^= 0xFF; this.f |= SM83_N | SM83_H; return 4;
        case 0x37: this.f = (this.f & SM83_Z) | SM83_C; return 4;
        case 0x3F: this.f = (this.f & (SM83_Z | SM83_C)) ^ SM83_C; return 4;
      }
    }
    // $C0-$FF
    const y = (op >> 3) & 7;
    switch (op) {
      case 0xC0: case 0xC8: case 0xD0: case 0xD8: if (!this.cond(y)) return 8; this.pc = this.pop(); return 20;
      case 0xC9: this.pc = this.pop(); return 16;
      case 0xD9: this.pc = this.pop(); this.ime = true; return 16;
      case 0xC1: case 0xD1: case 0xE1: this.set16(y >> 1, this.pop()); return 12;
      case 0xF1: { const v = this.pop(); this.a = v >> 8; this.f = v & 0xF0; return 12; }
      case 0xC5: case 0xD5: case 0xE5: this.push(this.r16(y >> 1)); return 16;
      case 0xF5: this.push(this.a << 8 | this.f); return 16;
      case 0xC2: case 0xCA: case 0xD2: case 0xDA: { const at = this.fetch16(); if (!this.cond(y)) return 12; this.pc = at; return 16; }
      case 0xC3: this.pc = this.fetch16(); return 16;
      case 0xE9: this.pc = this.hl; return 4;
      case 0xC4: case 0xCC: case 0xD4: case 0xDC: { const at = this.fetch16(); if (!this.cond(y)) return 12; this.push(this.pc); this.pc = at; return 24; }
      case 0xCD: { const at = this.fetch16(); this.push(this.pc); this.pc = at; return 24; }
      case 0xC6: case 0xCE: case 0xD6: case 0xDE: case 0xE6: case 0xEE: case 0xF6: case 0xFE: this.alu(y, this.fetch()); return 8;
      case 0xC7: case 0xCF: case 0xD7: case 0xDF: case 0xE7: case 0xEF: case 0xF7: case 0xFF:
        this.push(this.pc); this.pc = (this.rstBase + 8 * y) & 0xFFFF; return 16;
      case 0xCB: return this.cb();
      case 0xE0: this.write(0xFF00 | this.fetch(), this.a); return 12;
      case 0xF0: this.a = this.read(0xFF00 | this.fetch()); return 12;
      case 0xE2: this.write(0xFF00 | this.c, this.a); return 8;
      case 0xF2: this.a = this.read(0xFF00 | this.c); return 8;
      case 0xEA: this.write(this.fetch16(), this.a); return 16;
      case 0xFA: this.a = this.read(this.fetch16()); return 16;
      case 0xE8: this.sp = this.addSp(); return 16;
      case 0xF8: this.hl = this.addSp(); return 12;
      case 0xF9: this.sp = this.hl; return 8;
      case 0xF3: this.ime = false; this.eiNext = false; return 4;
      case 0xFB: this.eiNext = true; return 4;
    }
    this.locked = op + 1; this.pc = (this.pc - 1) & 0xFFFF;   // an opcode the chip does not have: it locks up
    return 4;
  }
  cb() {
    const op = this.fetch(), i = op & 7, y = (op >> 3) & 7, v = this.r8(i);
    if (op < 0x40) { this.set8(i, this.shift(y, v)); return i === 6 ? 16 : 8; }
    if (op < 0x80) { this.f = (this.f & SM83_C) | SM83_H | ((v >> y) & 1 ? 0 : SM83_Z); return i === 6 ? 12 : 8; }   // BIT
    this.set8(i, op < 0xC0 ? v & ~(1 << y) : v | 1 << y);                                                            // RES, SET
    return i === 6 ? 16 : 8;
  }
}
