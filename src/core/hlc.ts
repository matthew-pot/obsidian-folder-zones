/** Hybrid Logical Clock。文字列の比較だけで全順序になる（§4.1） */
export const formatId = (ms: number, counter: number, dev: string): string =>
  `${String(ms).padStart(13, "0")}.${counter.toString(16).padStart(4, "0")}.${dev}`;
export const idTime = (id: string): number => Number(id.slice(0, 13));
export const isOpId = (id: unknown): id is string => typeof id === "string" && /^\d{13}\.[0-9a-f]{4}\.dev-[0-9a-f]{8}$/.test(id);
export const idDev = (id: string): string => id.slice(19);

export class Hlc {
  private ms = 0;
  private counter = 0;
  /** 受け取った操作より必ず後になるように進める */
  observe(id: string): void {
    const ms = idTime(id);
    const c = parseInt(id.slice(14, 18), 16);
    if (ms > this.ms || (ms === this.ms && c > this.counter)) {
      this.ms = ms;
      this.counter = c;
    }
  }
  next(now: number, dev: string): string {
    if (now > this.ms) {
      this.ms = now;
      this.counter = 0;
    } else if (++this.counter > 0xffff) {
      this.ms++;
      this.counter = 0;
    }
    return formatId(this.ms, this.counter, dev);
  }
}
