/** Keep the first registration when a page also loads its own Perspective viewer or plugins.
 * Perspective 5.13 uses private registries for regular-layout and regular-table where supported.
 * The default entry points still register the viewer and plugins globally. Import this module
 * first and call restoreDefine() once the asynchronous imports have finished.
 */

const define = customElements.define.bind(customElements);
const lookup = customElements.get.bind(customElements);
// names this bundle registered itself
const ours = new Set<string>();

customElements.define = (
  name: string,
  ctor: CustomElementConstructor,
  options?: ElementDefinitionOptions,
) => {
  if (lookup(name)) return;
  define(name, ctor, options);
  ours.add(name);
};

/** Put the real `define` back, and warn if another copy had already registered any of `tags`, the
 * elements this bundle serves: the page keeps that copy's, which need not match the version this
 * package serves and its catalog describes. `served` names that version, e.g.
 * "@awesome.me/webawesome 3.12.0". A tag that is registered, but not by this bundle, is another
 * copy's -- whether the library skipped it just now or defines its elements later. */
export function restoreDefine(
  served: string,
  tags: readonly string[] = [],
): void {
  customElements.define = define;
  const taken = tags.filter((tag) => lookup(tag) && !ours.has(tag));
  if (!taken.length) return;
  const shown = taken
    .slice(0, 3)
    .map((tag) => `<${tag}>`)
    .join(", ");
  const more = taken.length > 3 ? ` and ${taken.length - 3} more` : "";
  console.warn(
    `${served}: another copy on the page already registered ${shown}${more}; the page keeps that copy's elements, which may not match this version`,
  );
}
