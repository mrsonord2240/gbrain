import { describe, test, expect } from 'bun:test';
import { extractEntityRefs, extractMarkdownLinks } from '../src/core/link-extraction.ts';

// Web clippers write footnote markers and bracketed image alt text as
// `[[1]](url)` / `![[Uncaptioned image]](url)`. Those are markdown links with a
// bracketed label, not wikilinks, so they must not become page refs.
describe('bracketed markdown labels are not wikilinks', () => {
  const clip = [
    'Lindenmayer used L-systems to model plants.[[1]](https://example.org/a#fn1)',
    'Affiliation: ![[Uncaptioned image]](https://arxiv.org/html/x/logo.png) Columbia',
  ].join('\n');

  test('DB path emits no refs for them', () => {
    expect(extractEntityRefs(clip)).toEqual([]);
  });

  test('filesystem path emits no links for them', () => {
    expect(extractMarkdownLinks(clip)).toEqual([]);
  });

  test('ordinary wikilinks still extract, including next to a bracketed label', () => {
    const body = 'See [[people/alice]] and [[topics/memory|Memory]] (notes). Also [[2]](https://x/#fn2).';
    const slugs = extractEntityRefs(body).map(r => r.slug);
    expect(slugs).toContain('people/alice');
    expect(slugs).toContain('topics/memory');
    expect(slugs).not.toContain('2');
    const fs = extractMarkdownLinks(body).map(l => l.relTarget);
    expect(fs).toEqual(['people/alice.md', 'topics/memory.md']);
  });

  test('qualified wikilinks followed by ( are skipped too', () => {
    expect(extractEntityRefs('[[default:notes/x]](https://x)')).toEqual([]);
  });
});
