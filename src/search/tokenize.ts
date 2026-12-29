// 全文検索のための区切り（§9.1）。日本語などの連なりは2文字ずつ、それ以外は語のまま
const RUN = /([\u3040-\u30ff\u3400-\u9fff\uf900-\ufaff々〆ー]+)|([\p{L}\p{M}\p{N}]+)/gu;
export const fold = (s: string): string => s.normalize("NFKC").toLowerCase();

interface Run { text: string; cjk: boolean }
function runs(s: string): Run[] {
  const out: Run[] = [];
  // 語の中に漢字などが混じるときは、そこで切り分ける
  for (const m of fold(s).matchAll(RUN)) {
    if (m[1]) out.push({ text: m[1], cjk: true });
    else for (const part of (m[2] ?? "").split(/([\u3040-\u30ff\u3400-\u9fff\uf900-\ufaff々〆ー]+)/)) if (part) out.push({ text: part, cjk: /^[\u3040-\u30ff\u3400-\u9fff\uf900-\ufaff々〆ー]/.test(part) });
  }
  return out;
}
function grams(r: Run, last: boolean): string[] {
  if (!r.cjk) return [r.text];
  const c = [...r.text];
  if (c.length === 1) return c;
  const out = c.slice(0, -1).map((x, i) => x + (c[i + 1] ?? ""));
  // 連なりの末尾の1文字も入れておくと、1文字の検索語が前方一致だけで引ける
  if (last) out.push(c[c.length - 1] ?? "");
  return out;
}
export const indexText = (s: string): string => runs(s).flatMap((r) => grams(r, true)).join(" ");

/** 検索欄の文字列から FTS5 の式を作る。空白で区切った語はすべて含むものを探す */
export function matchExpr(query: string): string | null {
  const terms = query.split(/[\s\u3000]+/).flatMap((t) => {
    const rs = runs(t);
    const g = rs.flatMap((r, i) => grams(r, i < rs.length - 1));
    return g.length ? [`"${g.join(" ")}" *`] : [];
  });
  return terms.length ? terms.join(" AND ") : null;
}

/** 抜き出しと強調のための位置。見つからなければ先頭を返す */
export function snippet(text: string, query: string, width = 60): { before: string; hit: string; after: string } {
  const flat = text.replace(/\s+/g, " ").trim();
  const low = flat.toLowerCase();
  const terms = query.split(/[\s\u3000]+/).filter(Boolean).flatMap((t) => [t.toLowerCase(), fold(t)]);
  for (const t of terms) {
    const i = low.indexOf(t);
    if (i < 0) continue;
    const from = Math.max(0, i - Math.floor(width / 3));
    return { before: (from ? "…" : "") + flat.slice(from, i), hit: flat.slice(i, i + t.length), after: flat.slice(i + t.length, i + t.length + width) };
  }
  return { before: flat.slice(0, width + 20), hit: "", after: "" };
}
