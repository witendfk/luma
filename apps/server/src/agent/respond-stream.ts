/** 只解码白名单教学内容块；半截JSON、内部记录及引用不能流到界面。 */
export function stringAt(raw: string, start: number): { value: string; end: number; complete: boolean } | null {
  if (raw[start] !== '"') return null;
  let value = '';
  for (let i = start + 1; i < raw.length; i++) {
    const ch = raw[i]!;
    if (ch === '"') return { value, end: i + 1, complete: true };
    if (ch.charCodeAt(0) < 32) return null;
    if (ch !== '\\') { value += ch; continue; }
    const escape = raw[++i];
    if (escape === undefined) break;
    const simple: Record<string, string> = { '"': '"', '\\': '\\', '/': '/', b: '\b', f: '\f', n: '\n', r: '\r', t: '\t' };
    if (escape in simple) value += simple[escape];
    else if (escape === 'u') {
      const hex = raw.slice(i + 1, i + 5);
      if (hex.length < 4) break;
      if (!/^[a-f\d]{4}$/i.test(hex)) return null;
      value += String.fromCharCode(parseInt(hex, 16)); i += 4;
    } else return null;
  }
  if (value.length && /[\uD800-\uDBFF]/.test(value[value.length - 1]!)) value = value.slice(0, -1);
  return { value, end: raw.length, complete: false };
}

/** Locate a top-level field without matching strings or nested metadata. Values may still be streaming. */
export function partialJsonField(raw: string, name: string): { raw: string; complete: boolean } | null {
  let i = 0;
  const ws = () => { while (i < raw.length && /\s/.test(raw[i]!)) i++; };
  ws(); if (raw[i++] !== '{') return null;
  for (;;) {
    ws(); const key = stringAt(raw, i);
    if (!key?.complete) return null;
    i = key.end; ws(); if (raw[i++] !== ':') return null;
    ws(); const start = i;
    let depth = 0, complete = false;
    if (raw[i] === '"') {
      const value = stringAt(raw, i);
      if (!value) return null;
      i = value.end; complete = value.complete;
    } else {
      while (i < raw.length) {
        const ch = raw[i]!;
        if (ch === '"') {
          const value = stringAt(raw, i);
          if (!value?.complete) { i = raw.length; break; }
          i = value.end; continue;
        }
        if ((ch === ',' || ch === '}') && depth === 0) { complete = true; break; }
        if (ch === '{' || ch === '[') depth++;
        else if (ch === '}' || ch === ']') {
          depth--;
          if (depth < 0) return null;
          if (depth === 0) { i++; complete = true; break; }
        }
        i++;
      }
    }
    const value = raw.slice(start, i);
    if (key.value === name) return { raw: value, complete };
    if (!complete) return null;
    try { JSON.parse(value); } catch { return null; }
    ws(); if (raw[i++] !== ',') return null;
  }
}

export function partialRespondText(raw: string): string | null {
  let i = 0;
  const ws = () => { while (i < raw.length && /\s/.test(raw[i]!)) i++; };
  const take = (char: string) => { ws(); return raw[i++] === char; };
  const str = () => { ws(); const value = stringAt(raw, i); if (value) i = value.end; return value; };
  if (!take('{')) return null;
  // JSON object key order is not guaranteed by the provider. Skip only complete top-level
  // values; never search a nested plan/ref string for a fake content field.
  for (;;) {
    const key = str(); if (!key?.complete || !take(':')) return null;
    if (key.value === 'content') { if (!take('[')) return null; break; }
    ws(); const start = i; let depth = 0;
    while (i < raw.length) {
      const ch = raw[i]!;
      if (ch === '"') { const value = stringAt(raw, i); if (!value?.complete) return null; i = value.end; continue; }
      if ((ch === ',' || ch === '}') && depth === 0) break;
      if (ch === '{' || ch === '[') depth++;
      else if (ch === '}' || ch === ']') depth--;
      if (depth < 0) return null;
      i++;
    }
    if (depth || i === raw.length) return null;
    try { const value = JSON.parse(raw.slice(start, i));
      if (key.value === 'disposition' && !['finish', 'wait_user'].includes(value)) return null;
    } catch { return null; }
    if (!take(',')) return null;
  }
  const parts: string[] = [];
  for (;;) {
    ws(); if (raw[i] === ']') return parts.join('\n\n');
    if (!take('{')) return parts.length ? parts.join('\n\n') : null;
    let type: string | undefined, text: ReturnType<typeof stringAt> | undefined;
    const blockText = () => !text ? '' : type === 'formula' ? `$$${text.value}${text.complete ? '$$' : ''}` : type === 'heading' ? `### ${text.value}` : text.value;
    const visible = () => {
      if (!type || !text) return parts.join('\n\n');
      return [...parts, blockText()].join('\n\n');
    };
    // Either key order is legal JSON. For text-first blocks wait for their actual
    // whitelisted type, then emit that block immediately instead of waiting for
    // the whole respond call. Type-first text still streams character by character.
    for (;;) {
      const key = str(); if (!key?.complete || !take(':')) return visible();
      if (key.value === 'type' && type === undefined) {
        const value = str();
        if (!value?.complete) return parts.join('\n\n');
        if (!['paragraph', 'heading', 'formula'].includes(value.value)) return parts.join('\n\n');
        type = value.value;
      } else if (key.value === 'text' && text === undefined) {
        text = str(); if (!text?.complete) return visible();
      } else return parts.join('\n\n');
      ws();
      if (raw[i] === '}') { i++; break; }
      if (raw[i] !== ',') return visible();
      i++;
    }
    if (!type || !text) return parts.join('\n\n');
    parts.push(blockText());
    ws(); if (raw[i] !== ',') return parts.join('\n\n');
    i++;
  }
}

/** Only the top-level public summary is visible, regardless of JSON key order. */
export function partialRespondSummary(raw: string): string | null {
  let i = 0;
  const ws = () => { while (i < raw.length && /\s/.test(raw[i]!)) i++; };
  const take = (char: string) => { ws(); return raw[i++] === char; };
  if (!take('{')) return null;
  for (;;) {
    ws();
    const key = stringAt(raw, i);
    if (!key?.complete) return null;
    i = key.end;
    if (!take(':')) return null;
    ws();
    if (key.value === 'reasoningSummary') return stringAt(raw, i)?.value ?? null;
    const start = i;
    let depth = 0;
    while (i < raw.length) {
      const ch = raw[i]!;
      if (ch === '"') {
        const value = stringAt(raw, i);
        if (!value?.complete) return null;
        i = value.end; continue;
      }
      if ((ch === ',' || ch === '}') && depth === 0) break;
      if (ch === '{' || ch === '[') depth++;
      else if (ch === '}' || ch === ']') depth--;
      if (depth < 0) return null;
      i++;
    }
    if (depth || i === raw.length) return null;
    try { JSON.parse(raw.slice(start, i)); } catch { return null; }
    if (!take(',')) return null;
  }
}
