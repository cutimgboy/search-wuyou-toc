const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

test('candidate detail drawer keeps recommendation-card profile in its original section with compact layout', () => {
  const appSource = fs.readFileSync(path.join(__dirname, '../public/app.js'), 'utf8');
  const drawerStart = appSource.indexOf('function renderCandidateDetailDrawer()');
  const drawerEnd = appSource.indexOf('function renderLlmEvaluationSection', drawerStart);
  assert.ok(drawerStart >= 0 && drawerEnd > drawerStart, 'renderCandidateDetailDrawer source should be locatable');
  const drawerSource = appSource.slice(drawerStart, drawerEnd);

  assert.match(drawerSource, /renderSourceProfileSection\(item\)/);
  assert.ok(
    drawerSource.indexOf('renderSourceProfileSection(item)') < drawerSource.indexOf("candidateDetail.followup.nextAction"),
    'recommendation-card profile should render above followup suggestions'
  );
  assert.doesNotMatch(drawerSource, /candidateDetail\.section\.profile/);
  assert.doesNotMatch(drawerSource, /candidate-facts-grid/);

  const evalStart = appSource.indexOf('function renderLlmEvaluationSection');
  const evalEnd = appSource.indexOf('function renderSourceProfileSection', evalStart);
  const evalSource = appSource.slice(evalStart, evalEnd);
  assert.doesNotMatch(evalSource, /renderSourceProfileTrace\(item\)/);
  assert.doesNotMatch(evalSource, /<details/);

  const sourceStart = appSource.indexOf('function renderSourceProfileSection');
  const sourceEnd = appSource.indexOf('function renderFullResumeSection', sourceStart);
  const source = appSource.slice(sourceStart, sourceEnd);
  assert.match(source, /source-profile-grid/);
  assert.match(source, /source-profile-item-\$\{escapeHtml\(row\.layout/);
});

test('candidate detail drawer labels chat-panel profile separately from recommendation-card profile', () => {
  const appSource = fs.readFileSync(path.join(__dirname, '../public/app.js'), 'utf8');
  const sourceStart = appSource.indexOf('function renderSourceProfileSection');
  const sourceEnd = appSource.indexOf('function renderFullResumeSection', sourceStart);
  const source = appSource.slice(sourceStart, sourceEnd);

  assert.match(source, /sourceProfileSource/);
  assert.match(source, /candidateDetail\.sourceProfile\.chatTitle/);
  assert.match(source, /candidateDetail\.sourceProfile\.chatSubtitle/);
});
