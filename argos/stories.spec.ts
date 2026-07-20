import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { argosScreenshot } from '@argos-ci/playwright';
import type { Page } from '@playwright/test';
import { test } from '@playwright/test';

type StoryIndex = {
  entries: Record<
    string,
    { id: string; title: string; name: string; type: string }
  >;
};

const indexPath = fileURLToPath(
  new URL('../storybook-static/index.json', import.meta.url),
);
const index: StoryIndex = JSON.parse(readFileSync(indexPath, 'utf-8'));

const only = process.env.ARGOS_ONLY?.split(',').map((s) => s.trim());

// The story's own Chromatic parameters, read at runtime from the built
// Storybook rather than parsed from the sources, so Storybook's own parameter
// inheritance applies and the resolution matches Chromatic's. Here that is the
// `chromatic: { disable: true }` on the markdown editor story, whose preview
// iframe hits a SvelteKit route that does not exist in a static build.
type ChromaticParams = {
  disable?: boolean;
  disableSnapshot?: boolean;
  delay?: number;
};

// Chromatic's default viewport, which is what applies here: no story in this
// repo declares `chromatic.viewports` or `chromatic.modes`, and
// `.storybook/preview.ts` renders the `light` theme by default.
const VIEWPORT_WIDTH = 1200;
const VIEWPORT_HEIGHT = 900;

const stories = Object.values(index.entries).filter(
  (entry) => entry.type === 'story' && (!only || only.includes(entry.id)),
);

// Wait for Storybook's own render cycle. Storybook 8+ exposes the active
// renders on `__STORYBOOK_PREVIEW__.storyRenders`; match the one for this
// story (fall back to the latest). Some stories render in a portal (modals,
// drawers, menus, toasts) and leave #storybook-root empty, so don't wait on
// the root.
const waitForStoryRendered = (page: Page, storyId: string) =>
  page.waitForFunction((id) => {
    const renders =
      (
        window as unknown as {
          __STORYBOOK_PREVIEW__?: {
            storyRenders?: { id?: string; phase?: string }[];
          };
        }
      ).__STORYBOOK_PREVIEW__?.storyRenders ?? [];
    const render =
      renders.find((r) => r.id === id) ?? renders[renders.length - 1];
    return render?.phase === 'completed' || render?.phase === 'finished';
  }, storyId);

// Read the merged `parameters.chromatic` off the rendered story.
const readChromaticParams = (
  page: Page,
  storyId: string,
): Promise<ChromaticParams> =>
  page.evaluate((id) => {
    const renders =
      (
        window as unknown as {
          __STORYBOOK_PREVIEW__?: {
            storyRenders?: {
              id?: string;
              story?: { parameters?: { chromatic?: Record<string, unknown> } };
            }[];
          };
        }
      ).__STORYBOOK_PREVIEW__?.storyRenders ?? [];
    const render =
      renders.find((r) => r.id === id) ?? renders[renders.length - 1];
    return (render?.story?.parameters?.chromatic ?? {}) as ChromaticParams;
  }, storyId);

for (const story of stories) {
  test(`${story.title} › ${story.name}`, async ({ page }) => {
    await page.setViewportSize({
      width: VIEWPORT_WIDTH,
      height: VIEWPORT_HEIGHT,
    });
    await page.goto(`/iframe.html?id=${story.id}&viewMode=story`);
    await waitForStoryRendered(page, story.id);

    const params = await readChromaticParams(page, story.id);

    // Honour the story's own Chromatic opt-out, under either spelling.
    test.skip(
      params.disable === true || params.disableSnapshot === true,
      'story opts out of snapshots (chromatic parameter)',
    );

    // Honour the story's own `chromatic.delay`.
    if (params.delay) {
      await page.waitForTimeout(params.delay);
    }

    // Components measure text before the webfonts finish loading and only
    // re-measure when a ResizeObserver fires. Wait for the fonts, then nudge
    // the viewport one pixel and back so size observers re-run with the final
    // font metrics.
    await page.evaluate(() => document.fonts.ready);
    await page.setViewportSize({
      width: VIEWPORT_WIDTH + 1,
      height: VIEWPORT_HEIGHT,
    });
    await page.setViewportSize({
      width: VIEWPORT_WIDTH,
      height: VIEWPORT_HEIGHT,
    });

    // Wait until the story markup holds still across two consecutive samples,
    // capped so endlessly looping stories still capture: several stories run a
    // `play` function that opens a menu or types into a field, and Svelte
    // transitions drive the overlays in and out.
    let previousMarkup = '';
    let stableSamples = 0;
    for (let i = 0; i < 40 && stableSamples < 2; i++) {
      const markup = await page.evaluate(() => document.body.innerHTML);
      stableSamples = markup === previousMarkup ? stableSamples + 1 : 0;
      previousMarkup = markup;
      if (stableSamples < 2) {
        await page.waitForTimeout(250);
      }
    }

    // Scrollable containers (overflowing tables, virtualized lists) may settle
    // on a non-deterministic offset: pin every scroll position.
    await page.evaluate(() => {
      for (const el of Array.from(document.querySelectorAll('*'))) {
        if (el.scrollLeft !== 0) {
          el.scrollLeft = 0;
        }
        if (el.scrollTop !== 0) {
          el.scrollTop = 0;
        }
      }
    });

    // SVG SMIL animations (`<animate>`) ignore `prefers-reduced-motion` and
    // aren't covered by Argos's animation stabilization, so a capture lands at
    // an arbitrary point of the timeline. Rewind them and pause.
    await page.evaluate(() => {
      for (const svg of Array.from(document.querySelectorAll('svg'))) {
        if (typeof svg.pauseAnimations !== 'function') {
          continue;
        }
        svg.setCurrentTime(0);
        svg.pauseAnimations();
      }
    });

    // Some stories deliberately render a busy state — the table's `updating`
    // variant, the skeletons, the spinners — and keep `aria-busy='true'` for
    // as long as they are mounted, so waiting for it to clear never settles.
    // Read that off the rendered DOM rather than guessing from the story name;
    // the markup has already held still above, so anything still busy here is
    // the story's intended state rather than a load in flight.
    const staysBusy = await page.evaluate(
      () => document.querySelector('[aria-busy="true"]') !== null,
    );

    await argosScreenshot(page, story.id, {
      stabilize: { waitForAriaBusy: !staysBusy },
    });
  });
}
