// The mirror renders answers as text. Remove Markdown stars while keeping
// literal stars in code, formulas, and explicitly escaped text.
const stars = /(?<!`)(`+)(?!`)[\s\S]+?\1(?!`)|\\\*|^[ \t]*\*[ \t]+(?=\S)|(?<!\*)(\*{1,3})(?!\*)([^\s*](?:[^\n*]*?[^\s*])?)\2(?!\*)/gmu;
/* 整理模型回复成镜面和语音可共用的纯文本，去掉只对 Markdown 有意义的标记。 */
export function plainReply(value) {
  if (typeof value !== 'string') return '';
  return value.replace(stars, (match, code, marker, inner, offset) => {
    if (code) return match;
    if (match === '\\*') return '*';
    if (!marker) return '';
    const before = value[offset - 1] || '', after = value[offset + match.length] || '';
    if (marker.length === 1 && /\w/.test(before) && /\w/.test(after)) return match;
    if (/\d/.test(before) && /\d/.test(after) && /^\d+(?:\.\d+)?$/.test(inner)) return match;
    return inner;
  }).trim();
}
