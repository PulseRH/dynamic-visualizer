// Event-driven organisation only: never changes saved visual settings.
export class SettingsNavigation {
  constructor(panel, get) {
    this.panel = panel;
    this.get = get;
    const byId = id => document.getElementById(id);
    const row = id => byId(id)?.closest('label') || byId(id);
    const group = (title, nodes) => {
      nodes = nodes.filter(Boolean);
      const fold = document.createElement('details');
      fold.className = 'fold settings-tier';
      const summary = document.createElement('summary');
      summary.textContent = title;
      fold.append(summary);
      nodes[0].before(fold);
      fold.append(...nodes);
      return fold;
    };
    const depth = byId('depthSeg').closest('section');
    const description = [...depth.querySelectorAll('p')].find(p => p.textContent.startsWith('AI fast uses'));
    if (description) byId('depthSeg').after(description);
    group('Advanced depth', [byId('depthTuning'), row('depthShape'), row('depthShapeMotion'),
      byId('occludedBackground').closest('details'), row('gapFill'), byId('gapFillRows').closest('details')]);
    group('Advanced colour & light', ['lightFollowMotion', 'preserveBoostColor', 'sizePulse',
      'vibrancyPulse', 'hueReaction', 'hueCycle', 'hueFocus'].map(row));
    // Keep response graphs and their explanations together when moving them.
    const start = row('audioCurvature'), motion = start.closest('section');
    const nodes = [...motion.children];
    group('Advanced motion & response', nodes.slice(nodes.indexOf(start)));
    this.dependencies = [
      [byId('depthTuning'), () => ['onnx', 'onnx-base'].includes(get('depthMode'))],
      [row('depthShapeMotion'), () => get('depthShape') > 0],
      [row('cleanDepthEdges'), () => get('depthMode') !== 'flat'],
      ...['reconstructionOcclusion', 'reconstructionPointLimit', 'reconstructionWidth', 'reconstructionBrightness']
        .map(id => [row(id), () => get('occludedBackground')]),
      [byId('occlusionMethodSeg'), () => get('occludedBackground') && get('reconstructionOcclusion')],
      ...['occlusionKeepOrder', 'occlusionHidesOriginal'].map(id => [row(id), () => get('occludedBackground') && get('reconstructionOcclusion') && get('occlusionMethod')!=='legacy']),
      // Legacy controls only apply to the previous per-edge method.
      [row('reconstructionSideOcclusion'), () => get('occludedBackground') && get('reconstructionOcclusion') && get('occlusionMethod')==='legacy' && get('gapFill')>0],
      [row('reconstructionSharedOcclusion'), () => get('occludedBackground') && get('reconstructionOcclusion') && get('occlusionMethod')==='legacy' && get('reconstructionSideOcclusion') && get('gapFill')>0],
      [byId('occlusionTuning'), () => get('occludedBackground') && get('reconstructionOcclusion') && (get('occlusionMethod')!=='legacy' || (get('reconstructionSideOcclusion') && get('reconstructionSharedOcclusion') && get('gapFill')>0))],
      ...['reconstructionFaceCoverage', 'reconstructionWallCoverage'].map(id => [row(id), () => get('occlusionMethod')==='legacy']),
      [byId('gapFillRows').closest('details'), () => get('gapFill') > 0],
      [row('gapFillThickness'), () => get('occludedBackground') && get('gapFillManualLimit')],
      ...['gapFillThicknessBias', 'gapFillThicknessBalance'].map(id => [row(id), () => get('occludedBackground') && get('gapFillForegroundLimit')]),
      ...['gapFillManualLimit', 'gapFillForegroundLimit'].map(id => [row(id), () => get('occludedBackground')]),
      ...['lightFollowMotion', 'preserveBoostColor'].map(id => [row(id), () => get('boost') > 0]),
      [row('hueFocus'), () => get('hueReaction') !== 0],
      [byId('curvatureSourceSeg'), () => get('audioCurvature') !== 0],
      [row('depthShadingMotion'), () => get('depthShading') > 0],
      [row('flybyExit'), () => get('idleSleep')],
      [row('previewFullQuality'), () => !get('settingsOnly') && !get('previewPaused')],
    ];
    this.badges = [];
    const badge = (id, tip, high = () => false) => {
      const control = byId(id), host = control.closest('label')?.querySelector('.lbl') || control.closest('label') || control;
      const mark = document.createElement('span');
      mark.className = 'resource-cost'; mark.textContent = '!'; mark.tabIndex = 0;
      mark.title = tip; mark.setAttribute('aria-label', tip);
      host.append(mark); this.badges.push([mark, high]);
    };
    badge('depthSeg', 'Preparation cost: AI depth downloads a model and uses extra memory while preparing an image. No continuous AI processing.');
    badge('aiFillThickness', 'Preparation cost: object masks run when needed for an image; results are cached.');
    badge('occludedBackground', 'Preparation and rendering cost: reconstructs hidden layers, then draws extra points while enabled.');
    badge('reconstructionSharedOcclusion', 'Rendering cost: one reduced-resolution GPU wall mask. Its render target is released when off or idle. No extra AI inference.');
    badge('reconstructionFaceCoverage', 'Rendering cost when above zero: one extra draw of up to 60k vertices and 120k surface triangles inside the existing mask. Connections are cached; no per-frame CPU sampling or extra AI run.', () => get('reconstructionFaceCoverage')>=2);
    badge('pointCount', 'Rendering cost: more points use more GPU work and memory. Red indicates 300k or more.', () => get('pointCount') >= 300000);
    badge('gapFillPointLimit', 'Rendering cost: extra fill points use GPU work and memory. Red indicates 300k or more.', () => get('gapFillPointLimit') >= 300000);
    badge('reconstructionPointLimit', 'Rendering cost: hidden points add GPU work and memory. Red indicates 150k or more.', () => get('reconstructionPointLimit') >= 150000);
    badge('previewFullQuality', 'Rendering cost: an active full-quality preview adds work alongside the wallpaper.');
    // Search lives in the image heading, so pinning keeps it at the top.
    const toolbar = document.createElement('div');
    toolbar.className = 'settings-search';
    toolbar.innerHTML = '<input id="settingsSearch" type="search" placeholder="Search settings…" aria-label="Search all settings" />';
    const heading = panel.querySelector('.image-heading');
    if (heading) heading.prepend(toolbar); else panel.querySelector('.panel-head').after(toolbar);
    const status = document.createElement('p');
    status.className = 'hint'; status.id = 'settingsSearchStatus'; status.setAttribute('role', 'status');
    (heading || toolbar).after(status);
    this.input = byId('settingsSearch'); this.status = status;
    // The image selector stays put; everything else is searchable.
    this.sections = [...panel.querySelectorAll(':scope > section')].filter(section => section.id !== 'wallpaperSelector');
    this.folds = [...panel.querySelectorAll('details')].filter(fold => !fold.closest('#wallpaperSelector'));
    // Searchable items: each direct child of a section or fold (a control row,
    // segmented choice, hint or group). Text is snapshotted once, including
    // tooltips, plus the titles of every fold/section containing the item.
    this.items = [];
    for (const container of [...this.sections, ...this.folds])
      for (const child of container.children) if (!child.matches('summary, h3, details')) this.items.push(child);
    this.itemText = new Map(this.items.map(item => {
      let context = '';
      for (let el = item.parentElement; el && el !== panel; el = el.parentElement) {
        if (el.tagName === 'DETAILS') context += ' ' + (el.querySelector(':scope > summary')?.textContent || '');
        if (el.tagName === 'SECTION') context += ' ' + (el.querySelector(':scope > h3')?.textContent || '');
      }
      return [item, {own: this.text(item), context: context.toLowerCase()}];
    }));
    this.input.addEventListener('input', () => this.update());
    this.input.addEventListener('keydown', event => {
      if (event.key === 'Escape') { this.input.value = ''; this.update(); event.stopPropagation(); }
    });
  }
  text(element) {
    return (element.textContent + ' ' + [...element.querySelectorAll('[data-tip]')].map(q => q.dataset.tip).join(' ')).toLowerCase();
  }
  update() {
    const query = this.input.value.trim().toLowerCase(), terms = query.split(/\s+/).filter(Boolean);
    const matches = text => terms.every(term => text.includes(term));
    // While searching, a matching option whose parent feature is off is
    // still shown (dimmed) rather than hidden, so it can be found.
    for (const [element, enabled] of this.dependencies) {
      const on = enabled();
      element?.classList.toggle('dependency-hidden', !on && !query);
      element?.classList.toggle('search-inactive', !on && !!query);
    }
    for (const [mark, high] of this.badges) mark.classList.toggle('high-cost', high());
    if (query && !this.savedFolds) this.savedFolds = new Map(this.folds.map(fold => [fold, fold.open]));
    let found = 0;
    for (const item of this.items) {
      const {own, context} = this.itemText.get(item);
      const match = !query || matches(own) || matches(own + ' ' + context) && terms.some(term => context.includes(term));
      item.classList.toggle('search-hidden', !match);
      if (query && match && item.matches('label, .seg')) found++;
    }
    const shows = container => this.items.some(item => container.contains(item) && !item.classList.contains('search-hidden'));
    for (const fold of this.folds) {
      const visible = !query || shows(fold);
      fold.classList.toggle('search-hidden', !visible);
      if (query) fold.open = visible && fold.id !== 'processUsage';
      else if (this.savedFolds) fold.open = this.savedFolds.get(fold);
    }
    for (const section of this.sections) section.classList.toggle('search-hidden', !!query && !shows(section));
    if (!query) this.savedFolds = null;
    this.panel.classList.toggle('searching', !!query);
    this.status.textContent = query ? (found ? `${found} matching setting${found === 1 ? '' : 's'}. Dimmed ones need their parent option turned on.` : 'No matching settings.') : '';
    this.status.hidden = !query;
    this.panel.dispatchEvent(new Event('settings-visibility'));
  }
}
