// Pure interaction state logic for the 3D tree node gestures.
//
// Gesture map:
//   click/tap a node             -> select + focus it (no Details panel,
//                                   so the tree stays visible on mobile)
//   double-click / double-tap    -> select + open Details
//   right-click / long-press     -> select + open context menu
//                                   (children / parents / details options)
//   click empty space / Esc      -> deselect + close Details + menu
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
//   type: "click" | "double-click" | "context" | "menu-children" |
//         "menu-parents" | "menu-details" | "empty" | "escape" |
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
                    ["deselect", "close-details", "close-menu"]);
      }
      // Single click only selects/focuses. Details stay as they are for
      // the same person, and close when moving to a different person so
      // the panel never blocks the tree on mobile.
      const keepDetails = event.personId === selectedId && detailsOpen;
      return done({ selectedId: event.personId, detailsOpen: keepDetails },
                  keepDetails ? ["select", "focus-gentle", "close-menu"]
                              : ["select", "focus-gentle", "close-details",
                                 "close-menu"]);
    }

    case "double-click": {
      if (!event.personId) return done({ selectedId, detailsOpen }, []);
      return done({ selectedId: event.personId, detailsOpen: true },
                  ["select", "open-details", "focus-gentle", "close-menu"]);
    }

    case "context": { // right-click / long-press: options menu
      if (!event.personId) return done({ selectedId, detailsOpen }, []);
      const keepDetails = event.personId === selectedId && detailsOpen;
      return done({ selectedId: event.personId, detailsOpen: keepDetails },
                  ["select", "focus-gentle", "open-menu"]);
    }

    case "menu-children": {
      if (!selectedId) return done({ selectedId, detailsOpen }, []);
      return done({ selectedId, detailsOpen },
                  event.hasChildren ? ["toggle-children", "close-menu"]
                                    : ["hint-no-children", "close-menu"]);
    }

    case "menu-parents": {
      if (!selectedId) return done({ selectedId, detailsOpen }, []);
      return done({ selectedId, detailsOpen },
                  event.hasParents ? ["toggle-parents", "close-menu"]
                                   : ["hint-no-parents", "close-menu"]);
    }

    case "badge-children": { // +N / − badge on the node itself
      if (!event.personId) return done({ selectedId, detailsOpen }, []);
      const keepDetails = event.personId === selectedId && detailsOpen;
      return done({ selectedId: event.personId, detailsOpen: keepDetails },
                  event.hasChildren
                    ? ["toggle-children", "close-menu"]
                    : ["hint-no-children", "close-menu"]);
    }

    case "badge-parents": {
      if (!event.personId) return done({ selectedId, detailsOpen }, []);
      const keepDetails = event.personId === selectedId && detailsOpen;
      return done({ selectedId: event.personId, detailsOpen: keepDetails },
                  event.hasParents
                    ? ["toggle-parents", "close-menu"]
                    : ["hint-no-parents", "close-menu"]);
    }

    case "menu-details": {
      if (!selectedId) return done({ selectedId, detailsOpen }, []);
      return done({ selectedId, detailsOpen: true },
                  ["open-details", "close-menu"]);
    }

    case "key-children": {
      if (!selectedId) return done({ selectedId, detailsOpen }, []);
      return done({ selectedId, detailsOpen },
                  event.hasChildren ? ["toggle-children"]
                                    : ["hint-no-children"]);
    }

    case "key-parents": {
      if (!selectedId) return done({ selectedId, detailsOpen }, []);
      return done({ selectedId, detailsOpen },
                  event.hasParents ? ["toggle-parents"]
                                   : ["hint-no-parents"]);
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
                  ["deselect", "close-details", "close-menu"]);
    }

    default:
      return done({ selectedId, detailsOpen }, []);
  }
}
