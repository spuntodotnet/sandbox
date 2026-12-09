// What makes the home (lib/home.ts) publishable — read by its test (lib/home.test.ts) and by vite.config.ts, whose
// build stops on an issue (the CI's too). It replaces the brand kit's `checkEdition`, gone with the edition: every
// text in both languages, its `*stars*` closed in each; every figure with its source; every link a path, an https
// address or an anchor. Pure.

import { HOME, type Locale } from './home';

export type HomeIssue = { path: string; message: string };

const LOCALES: Locale[] = ['en', 'fr'];
const isWords = (x: object): boolean => Object.keys(x).some((k) => (LOCALES as string[]).includes(k));
const stars = (s: string) => (s.match(/\*/g) ?? []).length;

export function homeIssues(home: object = HOME): HomeIssue[] {
  const out: HomeIssue[] = [];
  const walk = (x: unknown, path: string) => {
    if (Array.isArray(x)) return x.forEach((v, i) => walk(v, `${path}[${i}]`));
    if (!x || typeof x !== 'object') return;
    const o = x as Record<string, unknown>;
    if (isWords(o)) {
      for (const l of LOCALES) {
        const text = o[l];
        if (typeof text !== 'string' || !text.trim()) out.push({ path, message: `no ${l === 'en' ? 'English' : 'French'}` });
        else if (stars(text) % 2) out.push({ path, message: `(${l}) an odd number of * — the emphasis never closes` });
      }
      return;
    }
    // A figure: a value, what it counts, and where it comes from.
    if ('value' in o && 'label' in o) {
      if (typeof o.id !== 'string' || !o.id.trim()) out.push({ path, message: 'a figure without an id' });
      if (typeof o.source !== 'string' || !o.source.trim()) out.push({ path, message: `figure "${o.id}" has no source — every figure says where it comes from` });
    }
    // A comparison is figures too: it prints its source under the table.
    if ('them' in o && 'us' in o && 'rows' in o && (typeof o.source !== 'string' || !o.source.trim()))
      out.push({ path, message: 'a comparison without a source' });
    if (typeof o.href === 'string' && !/^(\/|https:\/\/|#)/.test(o.href)) out.push({ path, message: `links to "${o.href}" — a path, an https URL or an anchor` });
    for (const [k, v] of Object.entries(o)) walk(v, path ? `${path}.${k}` : k);
  };
  walk(home, '');
  return out;
}
