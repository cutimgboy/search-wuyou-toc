const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const stylesCss = fs.readFileSync(
  path.join(__dirname, '../public/styles.css'),
  'utf8'
);

function findRuleBlock(css, selectorPattern) {
  const re = new RegExp(`(?:^|\\})\\s*(${selectorPattern})\\s*\\{([^}]*)\\}`, 'm');
  const match = css.match(re);
  return match ? { selector: match[1], body: match[2] } : null;
}

test('.sticky-col-left pins to the left of the scroll container', () => {
  const rule = findRuleBlock(stylesCss, '\\.table-scroll\\s+\\.sticky-col-left');
  assert.ok(rule, '.table-scroll .sticky-col-left rule should exist');
  assert.match(rule.body, /position:\s*sticky/);
  assert.match(rule.body, /left:\s*0/);
});

test('.sticky-col-left-2 anchors at the select column width so it sits to the right of .sticky-col-left without overlap', () => {
  // The select-column cell uses .sticky-col-left {left:0}. When the name column also pins at
  // left:0, both stick to the scroll container's left edge and visually overlap. The name column
  // must instead pin at left = select-column width (52px, defined in .candidate-select-column).
  const rule = findRuleBlock(stylesCss, '\\.table-scroll\\s+\\.sticky-col-left-2');
  assert.ok(rule, '.table-scroll .sticky-col-left-2 rule should exist');
  assert.match(rule.body, /position:\s*sticky/);
  assert.match(rule.body, /left:\s*52px/);
});

test('thead and hover overrides also cover .sticky-col-left-2 to avoid color seams', () => {
  // The original thead/hover rules only mention .sticky-col-left and .sticky-col-right.
  // When the name column switches to .sticky-col-left-2, it would inherit the default
  // body background (--card) and leak a white seam against the gray header / hover band.
  const theadBodies = collectRuleBodies(
    stylesCss,
    '\\.table-scroll\\s+thead\\s+\\.sticky-col-left-2'
  );
  assert.ok(theadBodies.length > 0, 'thead .sticky-col-left-2 rule should exist');
  assert.match(theadBodies.join('\n'), /background:\s*var\(--secondary\)/);

  const hoverBodies = collectRuleBodies(
    stylesCss,
    '\\.table-scroll\\s+tr:hover\\s+\\.sticky-col-left-2'
  );
  assert.ok(hoverBodies.length > 0, 'tr:hover .sticky-col-left-2 rule should exist');
  assert.match(hoverBodies.join('\n'), /background:\s*var\(--primary-soft\)/);
});

test('.sticky-col-right pins to the right of the scroll container', () => {
  const rule = findRuleBlock(stylesCss, '\\.table-scroll\\s+\\.sticky-col-right');
  assert.ok(rule, '.table-scroll .sticky-col-right rule should exist');
  assert.match(rule.body, /position:\s*sticky/);
  assert.match(rule.body, /right:\s*0/);
});

test('.table-scroll provides the horizontal scroll context', () => {
  const rule = findRuleBlock(stylesCss, '\\.table-scroll');
  assert.ok(rule, '.table-scroll rule should exist');
  assert.match(rule.body, /overflow-x:\s*auto/);
});

function collectRuleBodies(css, selectorTokenPattern) {
  // Match any rule block whose selector list mentions the selector token (e.g. ".table-card"),
  // including grouped selectors like ".card, .table-card".
  const re = /([^{}]+)\{([^}]*)\}/g;
  const bodies = [];
  let m;
  while ((m = re.exec(css)) !== null) {
    const selectorList = m[1];
    if (new RegExp(`(^|[\\s,])${selectorTokenPattern}(\\s|,|$)`).test(selectorList)) {
      bodies.push(m[2]);
    }
  }
  return bodies;
}

test('sticky thead cells match the rest of the header background', () => {
  // <th> normally has background: var(--secondary). Without overriding for sticky thead,
  // the pinned header cell shows --card (white) while sibling headers show gray — a visible
  // color seam at the left/right edges while scrolling horizontally.
  const headBodies = collectRuleBodies(
    stylesCss,
    '\\.table-scroll\\s+thead\\s+\\.sticky-col-(left|right)'
  );
  assert.ok(headBodies.length > 0, 'thead sticky-col rule should exist');
  const combined = headBodies.join('\n');
  assert.match(
    combined,
    /background:\s*var\(--secondary\)/,
    'sticky thead cells need background:var(--secondary) so the header band looks continuous'
  );
});

test('sticky columns adopt the row hover background', () => {
  // tbody tr:hover paints with --primary-soft. Without matching the sticky cells'
  // background to that token (instead of var(--card)/white), hovered rows show
  // a white "scar" under the pinned first/last columns.
  const hoverBodies = collectRuleBodies(stylesCss, '\\.table-scroll\\s+tr:hover\\s+\\.sticky-col-left');
  assert.ok(hoverBodies.length > 0, 'tr:hover .sticky-col-* rule should exist');
  const allBodies = hoverBodies.join('\n');
  assert.match(
    allBodies,
    /background:\s*var\(--primary-soft\)/,
    'sticky cells on hovered row must use --primary-soft, not the default white card background'
  );
});

test('table-card does not expand beyond its grid track so .table-scroll can be the horizontal scroller', () => {
  // The candidate list lives inside <section class="content"><section class="table-card">...
  // .content is display:grid. Without min-width:0 on the grid item (or minmax(0,...) on the
  // track), the wide <table style="width:max-content"> pushes the grid item past the viewport,
  // the body scrolls horizontally instead of .table-scroll, and the sticky columns appear stuck
  // in their original position rather than pinned to the visible edge.
  const tableCardBodies = collectRuleBodies(stylesCss, '\\.table-card');
  assert.ok(tableCardBodies.length > 0, '.table-card rule should exist');
  const contentBodies = collectRuleBodies(stylesCss, '\\.content');

  const tableCardConstrained = tableCardBodies.some((body) => /min-width:\s*0/.test(body));
  const contentConstrained = contentBodies.some((body) =>
    /grid-template-columns:[^;]*minmax\(\s*0/.test(body)
  );

  assert.ok(
    tableCardConstrained || contentConstrained,
    '.table-card needs min-width:0 (or .content needs grid-template-columns: minmax(0, 1fr)) so the wide table cannot push the layout wider than the viewport'
  );
});
