import { Platform } from "obsidian";

/** 範囲選択。何も無いところから押したまま動かすと、枠に触れた項目を選ぶ */
export interface Box { l: number; r: number; t: number; b: number }
export interface Sweep {
  /** 枠を置く要素 */
  canvas(): HTMLElement;
  /** ここから始めてよいか */
  from(e: PointerEvent): boolean;
  /** 今の選択 */
  selected(): string[];
  /** 枠に触れている項目。座標は host の中身の左上から */
  touched(box: Box): string[];
  show(keys: string[]): void;
  /** 終わったとき。取りやめたときは、始める前の選択に戻す */
  done(keys: string[]): void;
}
const EDGE = 24;
const PAD = 4;

/** アイコンか名前の文字の上なら、つかんで動かすほうに譲る */
export function onHandle(cell: HTMLElement, e: PointerEvent): boolean {
  const name = cell.querySelector<HTMLElement>(".folder-zones-name");
  const icon = cell.querySelector<HTMLElement>(".folder-zones-icon");
  const rects = icon ? [icon.getBoundingClientRect()] : [];
  if (name) {
    // 名前の欄は行の幅まで伸びるので、文字のある所だけを見る。省略された分は欄の幅で切る
    const own = name.getBoundingClientRect();
    const text = cell.doc.createRange();
    text.selectNodeContents(name);
    for (const r of Array.from(text.getClientRects())) rects.push(new DOMRect(r.x, r.y, Math.min(r.right, own.right) - r.x, r.height));
  }
  return rects.some((r) => e.clientX >= r.left - PAD && e.clientX <= r.right + PAD && e.clientY >= r.top - PAD && e.clientY <= r.bottom + PAD);
}
export function listenSweep(host: HTMLElement, o: Sweep): void {
  let pressed = false;
  // 項目の余白から始めたときに、項目のドラッグを始めさせない
  host.addEventListener("dragstart", (e) => {
    if (!pressed) return;
    e.preventDefault();
    e.stopImmediatePropagation();
  }, { capture: true });
  host.addEventListener("pointerdown", (e) => {
    if (pressed || e.button !== 0 || e.pointerType === "touch") return;
    const box = host.getBoundingClientRect();
    if (e.clientX > box.left + host.clientWidth || !o.from(e)) return;
    pressed = true;
    const { win, doc } = host;
    const depth = host.scrollHeight;
    const at = (x: number, y: number): [number, number] => [Math.max(0, Math.min(host.clientWidth, x - box.left)), Math.max(0, Math.min(depth, y - box.top + host.scrollTop))];
    const [x0, y0] = at(e.clientX, e.clientY);
    const before = o.selected();
    // 修飾キーを押しながらなら、今の選択に足す
    const kept = e.shiftKey || (Platform.isMacOS ? e.metaKey : e.ctrlKey) ? before : [];
    let last = { x: e.clientX, y: e.clientY };
    let frame: HTMLElement | null = null;
    let keys = kept;
    const draw = (): void => {
      const [x1, y1] = at(last.x, last.y);
      if (!frame && Math.hypot(x1 - x0, y1 - y0) < 5) return;
      frame ??= createDiv({ cls: "folder-zones-marquee" });
      // 途中で中身が描き直されると、枠も消える
      if (!frame.isConnected) o.canvas().appendChild(frame);
      const b: Box = { l: Math.min(x0, x1), r: Math.max(x0, x1), t: Math.min(y0, y1), b: Math.max(y0, y1) };
      frame.setCssProps({ "--folder-zones-x": `${b.l}px`, "--folder-zones-y": `${b.t}px`, "--folder-zones-w": `${b.r - b.l}px`, "--folder-zones-h": `${b.b - b.t}px` });
      keys = [...new Set([...kept, ...o.touched(b)])];
      o.show(keys);
    };
    const move = (m: PointerEvent): void => {
      last = { x: m.clientX, y: m.clientY };
      draw();
    };
    // 端に寄せたままなら、続きを見せる
    const timer = win.setInterval(() => {
      if (!frame) return;
      const by = last.y < box.top + EDGE ? -12 : last.y > box.top + host.clientHeight - EDGE ? 12 : 0;
      const was = host.scrollTop;
      if (by) host.scrollTop += by;
      if (host.scrollTop !== was) draw();
    }, 30);
    const still = (x: Event): void => x.preventDefault();
    const stop = (): void => {
      pressed = false;
      win.clearInterval(timer);
      win.removeEventListener("pointermove", move);
      win.removeEventListener("pointerup", up);
      win.removeEventListener("pointercancel", cancel);
      win.removeEventListener("keydown", key, true);
      doc.removeEventListener("selectstart", still);
      frame?.remove();
    };
    const up = (): void => {
      stop();
      if (!frame) return;
      // 直後の click で、選択が消えたりゾーンが開いたりしないようにする。click が来なければ、次の click は邪魔しない
      const eat = (x: MouseEvent): void => x.stopImmediatePropagation();
      host.addEventListener("click", eat, { capture: true });
      win.setTimeout(() => host.removeEventListener("click", eat, { capture: true }));
      o.done(keys);
    };
    const cancel = (): void => {
      stop();
      if (frame) o.done(before);
    };
    const key = (k: KeyboardEvent): void => {
      if (k.key !== "Escape" || !frame) return;
      k.preventDefault();
      k.stopPropagation();
      cancel();
    };
    win.addEventListener("pointermove", move);
    win.addEventListener("pointerup", up);
    win.addEventListener("pointercancel", cancel);
    win.addEventListener("keydown", key, true);
    doc.addEventListener("selectstart", still);
  });
}
