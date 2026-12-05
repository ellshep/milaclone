// Issue #156: navigation moved out of main.js so the modules that navigate can be
// imported and unit-tested without booting the app. Views below are real
// GET /api/canvas/:id answers from a fresh board.
export const HOME = {
  canvas: { id: 'c_Mdw_eBugqEbl', title: 'Home', parentCanvasId: null, color: 'slate', icon: null },
  items: [
    {
      id: 'i_7p2D0Okt5x6J',
      canvasId: 'c_Mdw_eBugqEbl',
      parentItemId: null,
      type: 'board',
      x: 60,
      y: 60,
      w: 120,
      h: 120,
      z: 1,
      color: null,
      data: { childCanvasId: 'c_RSUfsf8PUv-N' },
      _childTitle: 'Recipes',
      _childCount: 0,
      _childColor: 'slate',
      _childIcon: 'house',
      _childAgentAccess: false,
    },
  ],
  breadcrumb: [{ id: 'c_Mdw_eBugqEbl', title: 'Home' }],
};
export const RECIPES = {
  canvas: { id: 'c_RSUfsf8PUv-N', title: 'Recipes', parentCanvasId: 'c_Mdw_eBugqEbl', color: 'slate', icon: 'house' },
  items: [],
  breadcrumb: [
    { id: 'c_Mdw_eBugqEbl', title: 'Home' },
    { id: 'c_RSUfsf8PUv-N', title: 'Recipes' },
  ],
};
