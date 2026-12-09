import { useDocStore } from "../state/useDocStore";
import { useTabsStore } from "../state/useTabsStore";
import { useUiStore } from "../state/useUiStore";
import { useJournalStore } from "../state/useJournalStore";
import { fetchJournalDay } from "../sync/api";
import { scheduleSave } from "../sync/autosave";
import { formatJournalTitle, journalIdFromDate } from "./journalDate";
import { prependBlock } from "./ops";

/**
 * Starts a new top-level bullet at the top of today's journal and puts the
 * caret in it — the one-click version of "scroll to the top, click the first
 * block, go to its start, press Enter".
 *
 * Reads no live focus: like the other toolbar actions (see activeBlock.ts) it
 * runs after the click has already blurred whatever was being edited.
 *
 * Today is the *browser's* today, which can differ from the Journals feed's
 * first day if the tab has been open across midnight (the feed is only fetched
 * once). When the feed's first day is today we use the feed, which is where the
 * user is working; otherwise today opens as its own journal-day tab rather than
 * silently editing a day the feed isn't showing.
 *
 * If the first block is already empty it is reused instead of stacking a second
 * empty bullet on top of it, so pressing the button twice is harmless.
 */
export async function startNewEntryToday(): Promise<void> {
  const now = new Date();
  const id = journalIdFromDate(now);

  if (!useDocStore.getState().docs[id]) {
    try {
      useDocStore.getState().setDoc(await fetchJournalDay(id.replace(/_/g, "-")));
    } catch (err) {
      console.error("could not load today's journal", err);
      return;
    }
  }
  const doc = useDocStore.getState().docs[id];
  if (!doc) return;

  const tabs = useTabsStore.getState();
  if (useJournalStore.getState().dayIds[0] === id) tabs.setActive("journals");
  else tabs.openTab({ kind: "journal-day", id, title: formatJournalTitle(now) });

  const first = doc.blocks[0];
  let focusId: string;
  if (first && first.depth === 0 && first.source === "") {
    focusId = first.id;
  } else {
    const { blocks, focus } = prependBlock(doc.blocks);
    useDocStore.getState().updateBlocks(id, () => blocks, true);
    scheduleSave(id);
    focusId = focus.blockId;
  }
  useUiStore.getState().requestFocus({ docId: id, blockId: focusId, pos: 0 });

  // The new block is above the fold when the feed was scrolled down.
  requestAnimationFrame(() => document.querySelector(".mn-main-pane")?.scrollTo({ top: 0 }));
}
