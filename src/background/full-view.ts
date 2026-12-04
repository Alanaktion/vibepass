/** Opens the full view (issue #15) in a new tab. */
import browser from '../shared/browser';
import { FULL_VIEW_PAGE, fullViewQuery, type FullViewParams } from '../shared/full-view';

export async function openFullView(params: Partial<FullViewParams> = {}): Promise<void> {
  await browser.tabs.create({
    url: browser.runtime.getURL(FULL_VIEW_PAGE + fullViewQuery(params)),
    active: true,
  });
}
