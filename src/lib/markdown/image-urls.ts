import { unified } from 'unified';
import remarkParse from 'remark-parse';
import remarkGfm from 'remark-gfm';
import remarkMath from 'remark-math';
import { visit } from 'unist-util-visit';

// The same reading of the source as the renderer's (index.tsx): what it would turn into an <img> is what
// this finds — inline images and the definitions that reference-style images point at. Raw HTML is text
// to the renderer, so an <img> tag in a body is not an image and is not listed.
const parser = unified().use(remarkParse).use(remarkGfm).use(remarkMath);

export function imageUrlsOf(source: string): string[] {
  const tree = parser.parse(source);
  const urls: string[] = [];
  const referenced = new Set<string>();
  visit(tree, 'image', (node) => { urls.push(node.url); });
  visit(tree, 'imageReference', (node) => { referenced.add(node.identifier); });
  visit(tree, 'definition', (node) => { if (referenced.has(node.identifier)) urls.push(node.url); });
  return urls;
}
