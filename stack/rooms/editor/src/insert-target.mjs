// Where a block added from the drawer goes: after the selected block, in the
// same area if that area takes this kind of block; otherwise after the
// selected block's top-level block on the page; with nothing selected, at
// the end of the page. Returns { zone, index }.

export const ROOT_ZONE = 'root:default-zone';

// The block with this id and the top-level block it's in, searching the
// page's blocks and every slot inside them.
function locate(content, id) {
  const walk = (list) => {
    for (const b of list || []) {
      if (b.props && b.props.id === id) return b;
      for (const v of Object.values(b.props || {})) {
        if (Array.isArray(v) && v.length && v[0] && v[0].type && v[0].props) {
          const hit = walk(v);
          if (hit) return hit;
        }
      }
    }
    return null;
  };
  for (let i = 0; i < content.length; i++) {
    const hit = walk([content[i]]);
    if (hit) return { block: hit, top: i };
  }
  return null;
}

export function insertTarget(appState, config, type) {
  const sel = appState.ui && appState.ui.itemSelector;
  const content = appState.data.content || [];
  if (!sel) return { zone: ROOT_ZONE, index: content.length };
  const zone = sel.zone || ROOT_ZONE;
  if (zone === ROOT_ZONE) return { zone, index: sel.index + 1 };
  const cut = zone.lastIndexOf(':');
  const parentId = zone.slice(0, cut);
  const slot = zone.slice(cut + 1);
  const found = locate(content, parentId);
  const parentType = found && found.block.type;
  const field = parentType && config.components[parentType] && config.components[parentType].fields && config.components[parentType].fields[slot];
  if (!field || !Array.isArray(field.allow) || field.allow.includes(type)) return { zone, index: sel.index + 1 };
  return { zone: ROOT_ZONE, index: found ? found.top + 1 : content.length };
}
