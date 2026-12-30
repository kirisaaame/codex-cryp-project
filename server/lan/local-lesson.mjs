// Called only for a locally served practice game or our own host page.
// A packaged page may already contain both assets. Never load a second player.
export async function attachLocalLesson(page) {
  if (await page.locator('#link-lesson').count()) return;
  const url = new URL(page.url());
  await page.addStyleTag({ url: new URL('/link-lesson.css', url).href });
  await page.addScriptTag({ type: 'module', url: new URL('/visualization/link-lesson.mjs', url).href });
}
