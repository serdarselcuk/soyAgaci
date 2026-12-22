// Pure interaction state logic for the 3D tree node gestures.
//
// Gesture map:
//   click/tap an unselected node -> select it + open Details
//   click/tap the selected node  -> toggle its children
//   right-click / long-press     -> select it + toggle its parents
//   click empty space / Esc      -> deselect + close Details
//   ArrowDown / ArrowUp          -> toggle selected node's children/parents
//
// The reducer returns the next state plus a list of action strings for
// the UI layer to perform (rendering, camera, toasts). It has no DOM or
// Three.js dependency and is unit-tested in Node.

export const initialInteractionState = Object.freeze({
  selectedId: null,
  detailsOpen: false,
});

// state: { selectedId, detailsOpen }
// event: { type, personId?, hasChildren?, hasParents? }
//   type: "click" | "parents" | "empty" | "escape" |
//         "key-children" | "key-parents" | "select" | "center"
// returns { state, actions }
export function nodeInteraction(state, event) {
  const selectedId = state?.selectedId ?? null;
  const detailsOpen = Boolean(state?.detailsOpen);
  const done = (next, actions) => ({ state: next, actions });

  switch (event?.type) {
    case "click": {
      if (!event.personId) {
        return done({ selectedId: null, detailsOpen: false },
                    ["deselect", "close-details"]);
      }
      if (event.personId !== selectedId) {
        return done({ selectedId: event.personId, detailsOpen: true },
                    ["select", "open-details", "focus-gentle"]);
      }
      // Already selected: toggle children, keep Details open.
      if (!event.hasChildren) {
        return done({ selectedId, detailsOpen: true },
                    ["open-details", "hint-no-children"]);
      }
      return done({ selectedId, detailsOpen: true },
                  ["toggle-children", "open-details"]);
    }

    case "parents": { // right-click / long-press / details button
      const personId = event.personId ?? selectedId;
      if (!personId) return done({ selectedId, detailsOpen }, []);
      const actions = [];
      if (personId !== selectedId) actions.push("select", "focus-gentle");
      actions.push(event.hasParents ? "toggle-parents" : "hint-no-parents",
                   "open-details");
      return done({ selectedId: personId, detailsOpen: true }, actions);
    }

    case "key-children": {
      if (!selectedId) return done({ selectedId, detailsOpen }, []);
      return done({ selectedId, detailsOpen: true },
                  event.hasChildren
                    ? ["toggle-children", "open-details"]
                    : ["open-details", "hint-no-children"]);
    }

    case "key-parents": {
      if (!selectedId) return done({ selectedId, detailsOpen }, []);
      return done({ selectedId, detailsOpen: true },
                  event.hasParents
                    ? ["toggle-parents", "open-details"]
                    : ["open-details", "hint-no-parents"]);
    }

    case "select": { // search / relative click / people list
      if (!event.personId) return done({ selectedId, detailsOpen }, []);
      return done({ selectedId: event.personId, detailsOpen: true },
                  ["select", "open-details", "focus"]);
    }

    case "center": { // Center on me: select me, don't force Details open
      if (!event.personId) return done({ selectedId, detailsOpen }, []);
      return done({ selectedId: event.personId, detailsOpen },
                  detailsOpen ? ["select", "open-details", "focus"]
                              : ["select", "focus"]);
    }

    case "empty":
    case "escape": {
      if (!selectedId && !detailsOpen) {
        return done({ selectedId: null, detailsOpen: false }, []);
      }
      return done({ selectedId: null, detailsOpen: false },
                  ["deselect", "close-details"]);
    }

    default:
      return done({ selectedId, detailsOpen }, []);
  }
}
