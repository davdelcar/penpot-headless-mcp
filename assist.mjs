// Gateway-side fixes around the official Penpot MCP tools. Pure functions, so
// they can be unit tested without a browser.

// Appended to high_level_overview. Each note corrects something the official
// instructions get wrong for Penpot 2.20, or a trap agents fell into.
export const GATEWAY_NOTES = `

# Notes from the headless gateway (Penpot 2.20)

* Per-side stroke widths (strokeWidthTop/Right/Bottom/Left) are NOT available in Penpot 2.20,
  despite the section above: setting them throws "object is not extensible". For a divider or
  a one-sided border, add a 1px Rectangle (e.g. in a flex column, horizontalSizing "fill").
* Layout bug: a flex board with dir "row" and auto height (\`flex.verticalSizing = "auto"\`) and
  \`alignItems = "stretch"\` ignores the height of children whose own height is "auto", so it
  collapses and later siblings overlap it (same for "column" + auto width + stretch).
  Use \`alignItems = "start"\` on auto-sized containers; to equalise heights, give the children
  a fixed height. The gateway warns in the log when it detects this after your code.
* execute_code is atomic for new shapes: if your code throws, the shapes it created on the
  current page are removed again and the error says how many. Changes to shapes that already
  existed are kept (and never replayed). Fix the code and run it again.
* Boards clip their content by default (\`clipContent = true\`); labels placed at negative or
  out-of-bounds coordinates (e.g. chart axis labels) are cut off unless you disable it.
* People usually look at the team they used last, which is often NOT the default team returned
  by \`penpotMgmt.listTeams()\`. Unless told otherwise, create projects and files in the team of
  the active document (\`headless_status\` → document.teamId / teamName), and give the person the
  \`link\` from headless_status rather than \`penpot.location.href\` (an internal address).
`;

const MARK = '/*__penpot_headless_gateway__*/';

// Wraps the agent's code so that a failure removes the shapes it created on the
// current page, and so that a known Penpot layout bug is reported in the log.
export function wrapExecuteCode(code) {
  if (code.startsWith(MARK)) return code;
  return `${MARK}
const __gwPage = penpot.currentPage?.id;
const __gwBefore = new Set(__gwPage ? penpotUtils.findShapes(() => true, penpot.root).map(s => s.id) : []);
let __gwResult;
try {
  __gwResult = await (async () => {
${code}
})();
} catch (__gwError) {
  let __gwRemoved = 0;
  try {
    if (__gwPage && penpot.currentPage?.id === __gwPage) {
      const fresh = penpotUtils.findShapes(s => !__gwBefore.has(s.id), penpot.root);
      const freshIds = new Set(fresh.map(s => s.id));
      for (const s of fresh) {
        if (s.parent && freshIds.has(s.parent.id)) continue;
        try { s.remove(); __gwRemoved++; } catch {}
      }
    }
  } catch {}
  const __gwMsg = String(__gwError && __gwError.message || __gwError);
  throw new Error(__gwMsg + (__gwRemoved
    ? \` [gateway: removed \${__gwRemoved} shape(s) this code had created; changes to existing shapes are kept]\`
    : ' [gateway: no new shapes to remove]'));
}
try {
  await penpot.waitForLayoutUpdate(10000);
  const bad = penpotUtils.findShapes(s => s.type === 'board' && s.flex && s.flex.alignItems === 'stretch' && s.children?.length && (
    ((s.flex.dir === 'row' || s.flex.dir === 'row-reverse') && s.flex.verticalSizing === 'auto' && s.children.some(c => c.height > s.height + 1)) ||
    ((s.flex.dir === 'column' || s.flex.dir === 'column-reverse') && s.flex.horizontalSizing === 'auto' && s.children.some(c => c.width > s.width + 1))
  ), penpot.root);
  if (bad.length) console.warn('[gateway] Penpot 2.20 layout bug: auto-sized flex board(s) with alignItems "stretch" are smaller than their content and will overlap what follows: '
    + bad.slice(0, 5).map(s => JSON.stringify(s.name) + ' (' + s.id + ')').join(', ')
    + '. Set alignItems = "start", or give the children a fixed size.');
} catch {}
return __gwResult;`;
}

// Hints appended to known Penpot errors.
const HINTS = [
  [/strokeWidth(Top|Right|Bottom|Left).*not extensible|not extensible.*strokeWidth(Top|Right|Bottom|Left)/s,
    'Penpot 2.20 has no per-side stroke widths: use a 1px Rectangle as the divider/border instead.'],
];

export function augmentResult(name, result, { origin, publicUri } = {}) {
  const local = origin && new URL(origin).origin;
  const pub = publicUri && new URL(publicUri).origin;
  const content = (result.content ?? []).map(item => {
    if (item.type !== 'text') return item;
    let text = item.text;
    // The headless browser may reach Penpot through an internal address; links
    // handed to people must use the public one.
    if (local && pub && local !== pub) text = text.split(local).join(pub);
    if (result.isError) for (const [re, hint] of HINTS) if (re.test(text)) text += `\n[gateway hint] ${hint}`;
    if (name === 'high_level_overview' && !result.isError) text += GATEWAY_NOTES;
    return { ...item, text };
  });
  return { ...result, content };
}

export function workspaceLink(base, document) {
  if (!base || !document?.fileId) return null;
  const params = new URLSearchParams({ 'team-id': document.teamId ?? '', 'file-id': document.fileId });
  if (document.pageId) params.set('page-id', document.pageId);
  return `${new URL(base).origin}/#/workspace?${params}`;
}
