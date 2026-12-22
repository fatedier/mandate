import { toast } from "sonner";
import { useBookmarksStore } from "@/store/bookmarks";
import { errorText } from "@shared/error-text";
import type { BookmarkDto, CreateBookmarkBody } from "@shared/api/bookmarks";

/** Saves or removes a bookmark and reports the outcome via toast. */
export async function toggleBookmarkAction(
  body: CreateBookmarkBody,
  existing: BookmarkDto | null
): Promise<void> {
  const store = useBookmarksStore.getState();
  try {
    if (existing) {
      await store.remove(existing.id);
      toast.success("Removed from Bookmarks");
    } else {
      await store.save(body);
      toast.success("Saved to Bookmarks");
    }
  } catch (err) {
    toast.error(errorText(err));
  }
}
