import { describe, expect, it } from 'vitest';
import { homeIssues } from './check-home';
import { CHROME, HOME } from './home';

describe('the home', () => {
  it('says everything in both languages, and where every figure comes from', () => {
    expect(homeIssues(HOME)).toEqual([]);
    expect(homeIssues(CHROME)).toEqual([]);
  });

  it('finds a figure without a source, a missing language, an unclosed emphasis', () => {
    const issues = homeIssues({
      facts: [{ id: 'boot', value: { en: '2.5 s', fr: '2,5 s' }, label: { en: 'a boot', fr: 'un démarrage' }, source: ' ' }],
      title: { en: 'Fast *enough.', fr: '' },
      why: { them: { en: 'a', fr: 'a' }, us: { en: 'b', fr: 'b' }, rows: [] },
      link: { label: { en: 'Docs', fr: 'Doc' }, href: 'docs' },
    });
    expect(issues.map((i) => `${i.path}: ${i.message}`)).toEqual([
      'facts[0]: figure "boot" has no source — every figure says where it comes from',
      'title: (en) an odd number of * — the emphasis never closes',
      'title: no French',
      'why: a comparison without a source',
      'link: links to "docs" — a path, an https URL or an anchor',
    ]);
  });

  it('shows every figure it measured', () => {
    const facts = [...HOME.measured.facts, ...HOME.metal.facts];
    expect(facts.map((f) => f.id)).toEqual(['sandbox-run', 'sandbox-pause', 'sandbox-resume', 'sandbox-fork', 'sandbox-fork-copy', 'sandbox-resume-metal', 'sandbox-fork-disk']);
    expect(new Set(facts.map((f) => f.id)).size).toBe(facts.length);
  });
});
