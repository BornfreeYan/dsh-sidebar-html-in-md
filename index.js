// Host half of the bundle. The plugin has no Node-side behaviour: everything
// happens in the browser half (lib/client.js), which registers a file viewer
// against the `betterSidebar` service. This entry only has to exist so the
// loader row can mount.
export function apply() {}
