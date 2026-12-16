// SPDX-License-Identifier: GPL-3.0-only
// Small text helpers every Minoarc page uses the same way: HTML escaping,
// counted nouns, file sizes and dates. Plain JavaScript with no browser API,
// so Node can use it too.

const HTML = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };

// Text made safe to put in HTML, also inside an attribute in either quote.
export function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => HTML[c]);
}

// "1 song", "3 songs", "2 graphics files": n and the noun for that count.
export function plural(n, one, many) {
  return `${n} ${n === 1 ? one : many || one + 's'}`;
}

// A byte count in B, KB or MB: "512 B", "1.5 KB", "48 KB", "2.3 MB".
export function formatSize(n) {
  if (n < 1024) return n + ' B';
  if (n < 1024 * 1024) return (n / 1024).toFixed(n < 10240 ? 1 : 0) + ' KB';
  return (n / 1024 / 1024).toFixed(1) + ' MB';
}

// A day in the reader's own language: "17 Dec 2026" (en-GB), "Dec 17, 2026" (en-US).
export function formatDate(ms, locale) {
  return new Date(ms).toLocaleDateString(locale, { year: 'numeric', month: 'short', day: 'numeric' });
}

// How long ago a time was: "just now", "5 min ago", "3 h ago", "2 d ago", then the day.
export function formatAgo(ms, now = Date.now(), locale) {
  const s = Math.max(0, (now - ms) / 1000);
  if (s < 60) return 'just now';
  if (s < 3600) return Math.floor(s / 60) + ' min ago';
  if (s < 86400) return Math.floor(s / 3600) + ' h ago';
  if (s < 86400 * 30) return Math.floor(s / 86400) + ' d ago';
  return formatDate(ms, locale);
}
