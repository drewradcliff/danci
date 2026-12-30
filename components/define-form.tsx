"use client";

import Link from "next/link";
import {
  useInfiniteQuery,
  useMutation,
  useQuery,
  useQueryClient,
  type InfiniteData,
} from "@tanstack/react-query";
import { FormEvent, useMemo, useRef, useState, useSyncExternalStore } from "react";

import { Button } from "@/components/ui/button";
import { serializeAnkiTsv } from "@/lib/anki-export";
import {
  addFlashcard as addFlashcardRequest,
  ApiClientError,
  deleteHistory as deleteHistoryRequest,
  definePhrase,
  fetchFlashcards,
  fetchHistory,
  importGuestData,
  queryKeys,
  removeFlashcard as removeFlashcardRequest,
  type DeleteHistorySuccess,
  type DefineApiSuccess,
  type FlashcardsApiSuccess,
  type FlashcardItem,
  type HistoryApiSuccess,
  type HistoryItem,
  type ImportGuestDataSuccess,
  type RemoveFlashcardSuccess,
  type ToggleFlashcardSuccess,
} from "@/lib/client-api";
import {
  addGuestFlashcard,
  addGuestHistoryRecord,
  buildGuestHistoryRecord,
  clearGuestStore,
  deleteGuestHistory,
  getGuestStoreSnapshot,
  GUEST_FLASHCARD_LIMIT,
  GUEST_HISTORY_LIMIT,
  guestStoreHasContent,
  normalizeGuestImportPayload,
  removeGuestFlashcard,
  saveGuestStore,
  subscribeGuestStore,
  toFlashcardItems,
  toHistoryItems,
  type GuestStoreData,
} from "@/lib/guest-storage";

type PreviewParts = {
  before: string;
  marked: string;
  after: string;
};

type WordSegment = {
  text: string;
  selectable: boolean;
  normalizedWord?: string;
};

type ManageableView = "history" | "flashcards";
type ActiveView = "define" | ManageableView;

type DefineFormProps = {
  isSignedIn: boolean;
};

const HISTORY_PAGE_SIZE = 20;
const EMPTY_GUEST_STORE: GuestStoreData = {
  version: 1,
  history: [],
  flashcards: [],
};

function getPreviewParts(phrase: string): PreviewParts | null {
  const markedMatch = phrase.match(/\*([^*]+)\*/);
  if (!markedMatch || typeof markedMatch.index !== "number") {
    return null;
  }

  const marked = (markedMatch[1] ?? "").trim();
  if (!marked) {
    return null;
  }

  const start = markedMatch.index;
  const end = start + markedMatch[0].length;

  return {
    before: phrase.slice(0, start).replace(/\*/g, ""),
    marked,
    after: phrase.slice(end).replace(/\*/g, ""),
  };
}

function stripMarkers(phrase: string) {
  return phrase.replace(/\*/g, "");
}

function normalizeWordToken(token: string): string | null {
  const normalized = token.trim().replace(/^[^A-Za-z0-9]+|[^A-Za-z0-9]+$/g, "");
  return normalized ? normalized : null;
}

function tokenizeSelectableSentence(phrase: string): WordSegment[] {
  const cleanPhrase = stripMarkers(phrase);
  if (!cleanPhrase) {
    return [];
  }

  const matcher = /([A-Za-z0-9]+(?:['’-][A-Za-z0-9]+)*)/g;
  const chunks: WordSegment[] = [];
  let cursor = 0;

  for (const match of cleanPhrase.matchAll(matcher)) {
    const index = match.index ?? 0;
    const token = match[0] ?? "";

    if (index > cursor) {
      chunks.push({
        text: cleanPhrase.slice(cursor, index),
        selectable: false,
      });
    }

    const normalizedWord = normalizeWordToken(token);
    chunks.push({
      text: token,
      selectable: Boolean(normalizedWord),
      normalizedWord: normalizedWord ?? undefined,
    });
    cursor = index + token.length;
  }

  if (cursor < cleanPhrase.length) {
    chunks.push({
      text: cleanPhrase.slice(cursor),
      selectable: false,
    });
  }

  return chunks;
}

function adjustTextareaHeight(textarea: HTMLTextAreaElement) {
  textarea.style.height = "auto";
  textarea.style.height = `${textarea.scrollHeight}px`;
}

function mergeHistory(previous: HistoryItem[], incoming: HistoryItem[]): HistoryItem[] {
  const merged = [...incoming, ...previous];
  const seen = new Set<string>();
  return merged.filter((item) => {
    if (seen.has(item.id)) {
      return false;
    }

    seen.add(item.id);
    return true;
  });
}

function getErrorMessage(error: unknown, fallbackMessage: string) {
  if (error instanceof ApiClientError) {
    return error.message || fallbackMessage;
  }

  if (error instanceof Error) {
    return error.message || fallbackMessage;
  }

  return fallbackMessage;
}

function mapHistoryPages(
  data: InfiniteData<HistoryApiSuccess, string | null> | undefined,
  mapItem: (item: HistoryItem) => HistoryItem,
) {
  if (!data) {
    return data;
  }

  return {
    ...data,
    pages: data.pages.map((page) => ({
      ...page,
      items: page.items.map(mapItem),
    })),
  };
}

function prependHistoryItem(
  data: InfiniteData<HistoryApiSuccess, string | null> | undefined,
  item: HistoryItem,
): InfiniteData<HistoryApiSuccess, string | null> {
  if (!data || data.pages.length === 0) {
    return {
      pageParams: [null],
      pages: [
        {
          items: [item],
          nextCursor: null,
        },
      ],
    };
  }

  const [firstPage, ...restPages] = data.pages;

  return {
    ...data,
    pages: [
      {
        ...firstPage,
        items: mergeHistory(firstPage.items, [item]),
      },
      ...restPages,
    ],
  };
}

function replaceOrPrependFlashcard(
  cards: FlashcardItem[] | undefined,
  card: FlashcardItem,
  options?: { removeId?: string },
) {
  const filtered = (cards ?? []).filter(
    (current) => current.id !== card.id && current.id !== options?.removeId,
  );

  return [card, ...filtered];
}

function createOptimisticFlashcard(item: HistoryItem, flashcardId: string): FlashcardItem {
  return {
    id: flashcardId,
    term: item.targetText,
    lookupHistoryId: item.id,
    createdAt: new Date().toISOString(),
    content: {
      phraseInput: item.phraseInput,
      targetText: item.targetText,
      word: item.targetText,
      structured: null,
      fallbackText: item.resultPreview,
      definition: null,
      resultPreview: item.resultPreview,
    },
  };
}

function focusAfterRowRemoval(
  button: HTMLButtonElement,
  fallback: HTMLButtonElement | null,
) {
  if (document.activeElement !== button) {
    return;
  }

  const row = button.closest("article");
  const selector = "button[data-row-remove]:not(:disabled)";
  const next = row?.nextElementSibling?.querySelector<HTMLButtonElement>(selector);
  const previous = row?.previousElementSibling?.querySelector<HTMLButtonElement>(selector);
  (next ?? previous ?? fallback)?.focus({ preventScroll: true });
}

export function DefineForm({ isSignedIn }: DefineFormProps) {
  const queryClient = useQueryClient();
  const phraseTextareaRef = useRef<HTMLTextAreaElement | null>(null);
  const historyManageButtonRef = useRef<HTMLButtonElement | null>(null);
  const flashcardsManageButtonRef = useRef<HTMLButtonElement | null>(null);

  const [activeView, setActiveView] = useState<ActiveView>("define");
  const [managedView, setManagedView] = useState<ManageableView | null>(null);
  const isManagingHistory = managedView === "history";
  const isManagingFlashcards = managedView === "flashcards";
  const [phrase, setPhrase] = useState("");
  const [selectedWord, setSelectedWord] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<DefineApiSuccess | null>(null);
  const [historyActionError, setHistoryActionError] = useState<string | null>(null);
  const [flashcardsActionError, setFlashcardsActionError] = useState<string | null>(null);
  const [showAnkiHelp, setShowAnkiHelp] = useState(false);
  const [expandedFlashcardId, setExpandedFlashcardId] = useState<string | null>(null);
  const [dismissedImportPrompt, setDismissedImportPrompt] = useState(false);
  const guestStore = useSyncExternalStore(
    subscribeGuestStore,
    getGuestStoreSnapshot,
    () => EMPTY_GUEST_STORE,
  );

  function updateGuestStore(nextStore: GuestStoreData) {
    saveGuestStore(nextStore);
  }

  const preview = getPreviewParts(phrase);
  const mirroredSentence = stripMarkers(phrase);
  const selectableSentence = useMemo(() => tokenizeSelectableSentence(phrase), [phrase]);
  const markerSelectedWord = preview?.marked.trim() || null;
  const targetWord = selectedWord ?? markerSelectedWord;

  const historyQuery = useInfiniteQuery({
    queryKey: queryKeys.history(HISTORY_PAGE_SIZE),
    queryFn: ({ pageParam }) =>
      fetchHistory({ cursor: pageParam, limit: HISTORY_PAGE_SIZE }),
    initialPageParam: null as string | null,
    getNextPageParam: (lastPage) => lastPage.nextCursor,
    enabled: isSignedIn,
  });

  const flashcardsQuery = useQuery({
    queryKey: queryKeys.flashcards(),
    queryFn: fetchFlashcards,
    select: (data) => data.items,
    enabled: isSignedIn,
  });

  const addFlashcardMutation = useMutation<
    ToggleFlashcardSuccess,
    Error,
    HistoryItem,
    {
      previousHistory?: InfiniteData<HistoryApiSuccess, string | null>;
      previousFlashcards?: FlashcardsApiSuccess;
      optimisticFlashcardId: string;
    }
  >({
    mutationFn: (item) => addFlashcardRequest(item.id),
    onMutate: async (item) => {
      setHistoryActionError(null);
      setFlashcardsActionError(null);

      await Promise.all([
        queryClient.cancelQueries({ queryKey: queryKeys.history(HISTORY_PAGE_SIZE) }),
        queryClient.cancelQueries({ queryKey: queryKeys.flashcards() }),
      ]);

      const previousHistory = queryClient.getQueryData<
        InfiniteData<HistoryApiSuccess, string | null>
      >(queryKeys.history(HISTORY_PAGE_SIZE));
      const previousFlashcards = queryClient.getQueryData<FlashcardsApiSuccess>(
        queryKeys.flashcards(),
      );

      const optimisticFlashcardId = `optimistic-${item.id}`;

      queryClient.setQueryData<InfiniteData<HistoryApiSuccess, string | null>>(
        queryKeys.history(HISTORY_PAGE_SIZE),
        (current) =>
          mapHistoryPages(current, (historyItem) =>
            historyItem.id === item.id
              ? {
                  ...historyItem,
                  flashcard: {
                    id: optimisticFlashcardId,
                    term: item.targetText,
                  },
                }
              : historyItem,
          ),
      );

      queryClient.setQueryData<FlashcardsApiSuccess>(queryKeys.flashcards(), (current) => ({
        items: replaceOrPrependFlashcard(
          current?.items,
          createOptimisticFlashcard(item, optimisticFlashcardId),
        ),
      }));

      return {
        previousHistory,
        previousFlashcards,
        optimisticFlashcardId,
      };
    },
    onError: (mutationError, _item, context) => {
      if (context?.previousHistory) {
        queryClient.setQueryData(queryKeys.history(HISTORY_PAGE_SIZE), context.previousHistory);
      }
      if (context?.previousFlashcards) {
        queryClient.setQueryData(queryKeys.flashcards(), context.previousFlashcards);
      }

      setHistoryActionError(getErrorMessage(mutationError, "Unable to add flashcard."));
    },
    onSuccess: (payload, item, context) => {
      const flashcardId = payload.flashcardId ?? context?.optimisticFlashcardId ?? item.id;
      const term = payload.term ?? item.targetText;

      queryClient.setQueryData<InfiniteData<HistoryApiSuccess, string | null>>(
        queryKeys.history(HISTORY_PAGE_SIZE),
        (current) =>
          mapHistoryPages(current, (historyItem) =>
            historyItem.id === item.id
              ? {
                  ...historyItem,
                  flashcard: {
                    id: flashcardId,
                    term,
                  },
                }
              : historyItem,
          ),
      );

      queryClient.setQueryData<FlashcardsApiSuccess>(queryKeys.flashcards(), (current) => ({
        items: replaceOrPrependFlashcard(
          current?.items,
          {
            ...(current?.items.find((card) => card.id === context?.optimisticFlashcardId) ??
              createOptimisticFlashcard(item, flashcardId)),
            id: flashcardId,
            term,
          },
          { removeId: context?.optimisticFlashcardId },
        ),
      }));
    },
    onSettled: async () => {
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: queryKeys.history(HISTORY_PAGE_SIZE) }),
        queryClient.invalidateQueries({ queryKey: queryKeys.flashcards() }),
      ]);
    },
  });

  const removeFlashcardMutation = useMutation<
    RemoveFlashcardSuccess,
    Error,
    {
      flashcardId: string;
      historyId?: string;
      fromFlashcardsView?: boolean;
    },
    {
      previousHistory?: InfiniteData<HistoryApiSuccess, string | null>;
      previousFlashcards?: FlashcardsApiSuccess;
    }
  >({
    mutationFn: ({ flashcardId }) => removeFlashcardRequest(flashcardId),
    onMutate: async ({ flashcardId }) => {
      setHistoryActionError(null);
      setFlashcardsActionError(null);

      await Promise.all([
        queryClient.cancelQueries({ queryKey: queryKeys.history(HISTORY_PAGE_SIZE) }),
        queryClient.cancelQueries({ queryKey: queryKeys.flashcards() }),
      ]);

      const previousHistory = queryClient.getQueryData<
        InfiniteData<HistoryApiSuccess, string | null>
      >(queryKeys.history(HISTORY_PAGE_SIZE));
      const previousFlashcards = queryClient.getQueryData<FlashcardsApiSuccess>(
        queryKeys.flashcards(),
      );

      queryClient.setQueryData<InfiniteData<HistoryApiSuccess, string | null>>(
        queryKeys.history(HISTORY_PAGE_SIZE),
        (current) =>
          mapHistoryPages(current, (historyItem) =>
            historyItem.flashcard?.id === flashcardId
              ? {
                  ...historyItem,
                  flashcard: null,
                }
              : historyItem,
          ),
      );

      queryClient.setQueryData<FlashcardsApiSuccess>(queryKeys.flashcards(), (current) => ({
        items: (current?.items ?? []).filter((item) => item.id !== flashcardId),
      }));

      return {
        previousHistory,
        previousFlashcards,
      };
    },
    onError: (mutationError, variables, context) => {
      if (context?.previousHistory) {
        queryClient.setQueryData(queryKeys.history(HISTORY_PAGE_SIZE), context.previousHistory);
      }
      if (context?.previousFlashcards) {
        queryClient.setQueryData(queryKeys.flashcards(), context.previousFlashcards);
      }

      const message = getErrorMessage(mutationError, "Unable to remove flashcard.");
      if (variables.fromFlashcardsView) {
        setFlashcardsActionError(message);
      } else {
        setHistoryActionError(message);
      }
    },
    onSuccess: (_, variables) => {
      setExpandedFlashcardId((current) =>
        current === variables.flashcardId ? null : current,
      );
    },
    onSettled: async () => {
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: queryKeys.history(HISTORY_PAGE_SIZE) }),
        queryClient.invalidateQueries({ queryKey: queryKeys.flashcards() }),
      ]);
    },
  });

  const defineMutation = useMutation({
    mutationFn: definePhrase,
    onMutate: () => {
      setError(null);
      setResult(null);
    },
    onSuccess: async (payload) => {
      setResult(payload);
      setActiveView("define");
      setManagedView(null);
      setPhrase("");
      setSelectedWord(null);
      if (phraseTextareaRef.current) {
        adjustTextareaHeight(phraseTextareaRef.current);
      }

      if (payload.storageMode === "guest") {
        const record = buildGuestHistoryRecord(payload);
        updateGuestStore(addGuestHistoryRecord(guestStore, record));
        return;
      }

      if (payload.historyItem) {
        queryClient.setQueryData<InfiniteData<HistoryApiSuccess, string | null>>(
          queryKeys.history(HISTORY_PAGE_SIZE),
          (current) => prependHistoryItem(current, payload.historyItem!),
        );
        return;
      }

      await queryClient.invalidateQueries({
        queryKey: queryKeys.history(HISTORY_PAGE_SIZE),
      });
    },
    onError: (mutationError) => {
      setError(
        getErrorMessage(mutationError, "Something went wrong while defining the word."),
      );
    },
  });

  const deleteHistoryMutation = useMutation<
    DeleteHistorySuccess,
    Error,
    { historyId: string; flashcardId?: string },
    {
      previousHistory?: InfiniteData<HistoryApiSuccess, string | null>;
      previousFlashcards?: FlashcardsApiSuccess;
    }
  >({
    mutationFn: ({ historyId }) => deleteHistoryRequest(historyId),
    onMutate: async ({ historyId, flashcardId }) => {
      setHistoryActionError(null);
      setFlashcardsActionError(null);

      await Promise.all([
        queryClient.cancelQueries({ queryKey: queryKeys.history(HISTORY_PAGE_SIZE) }),
        queryClient.cancelQueries({ queryKey: queryKeys.flashcards() }),
      ]);

      const previousHistory = queryClient.getQueryData<
        InfiniteData<HistoryApiSuccess, string | null>
      >(queryKeys.history(HISTORY_PAGE_SIZE));
      const previousFlashcards = queryClient.getQueryData<FlashcardsApiSuccess>(
        queryKeys.flashcards(),
      );

      queryClient.setQueryData<InfiniteData<HistoryApiSuccess, string | null>>(
        queryKeys.history(HISTORY_PAGE_SIZE),
        (current) => {
          if (!current) {
            return current;
          }

          return {
            ...current,
            pages: current.pages.map((page) => ({
              ...page,
              items: page.items.filter((item) => item.id !== historyId),
            })),
          };
        },
      );

      queryClient.setQueryData<FlashcardsApiSuccess>(queryKeys.flashcards(), (current) => ({
        items: (current?.items ?? []).filter(
          (item) =>
            item.lookupHistoryId !== historyId && (!flashcardId || item.id !== flashcardId),
        ),
      }));

      return {
        previousHistory,
        previousFlashcards,
      };
    },
    onError: (mutationError, _variables, context) => {
      if (context?.previousHistory) {
        queryClient.setQueryData(queryKeys.history(HISTORY_PAGE_SIZE), context.previousHistory);
      }
      if (context?.previousFlashcards) {
        queryClient.setQueryData(queryKeys.flashcards(), context.previousFlashcards);
      }

      setHistoryActionError(
        getErrorMessage(mutationError, "Unable to delete history entry."),
      );
    },
    onSuccess: (payload, variables) => {
      const removedFlashcardIds = new Set(payload.removedFlashcardIds ?? []);
      if (variables.flashcardId) {
        removedFlashcardIds.add(variables.flashcardId);
      }

      if (removedFlashcardIds.size > 0) {
        queryClient.setQueryData<FlashcardsApiSuccess>(queryKeys.flashcards(), (current) => ({
          items: (current?.items ?? []).filter((item) => !removedFlashcardIds.has(item.id)),
        }));
      }

      setExpandedFlashcardId((current) =>
        current && removedFlashcardIds.has(current) ? null : current,
      );
    },
    onSettled: async () => {
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: queryKeys.history(HISTORY_PAGE_SIZE) }),
        queryClient.invalidateQueries({ queryKey: queryKeys.flashcards() }),
      ]);
    },
  });

  const importGuestDataMutation = useMutation<
    ImportGuestDataSuccess,
    Error,
    GuestStoreData
  >({
    mutationFn: (store) =>
      importGuestData({
        history: store.history,
        flashcards: store.flashcards,
      }),
    onSuccess: async () => {
      clearGuestStore();
      setDismissedImportPrompt(true);
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: queryKeys.history(HISTORY_PAGE_SIZE) }),
        queryClient.invalidateQueries({ queryKey: queryKeys.flashcards() }),
      ]);
    },
  });

  const guestHistoryItems = useMemo(() => toHistoryItems(guestStore), [guestStore]);
  const guestFlashcards = useMemo(() => toFlashcardItems(guestStore), [guestStore]);
  const historyItems = isSignedIn
    ? historyQuery.data?.pages.flatMap((page) => page.items) ?? []
    : guestHistoryItems;
  const flashcards = isSignedIn ? flashcardsQuery.data ?? [] : guestFlashcards;
  // The flashcards GET returns all saved cards, unlike paginated history.
  // Don't download optimistic cards while they still contain only a preview.
  const canExport =
    !isSignedIn ||
    (flashcardsQuery.isSuccess &&
      flashcardsQuery.fetchStatus === "idle" &&
      !addFlashcardMutation.isPending &&
      !removeFlashcardMutation.isPending &&
      !deleteHistoryMutation.isPending &&
      !importGuestDataMutation.isPending);
  const isLoading = defineMutation.isPending;
  const isHistoryLoading = isSignedIn ? historyQuery.isPending && !historyQuery.data : false;
  const isHistoryLoadingMore = isSignedIn ? historyQuery.isFetchingNextPage : false;
  const isFlashcardsLoading = isSignedIn
    ? flashcardsQuery.isPending && !flashcardsQuery.data
    : false;
  const historyPendingMessage = deleteHistoryMutation.isPending
    ? "Deleting history entry…"
    : addFlashcardMutation.isPending
      ? "Adding flashcard…"
      : removeFlashcardMutation.isPending && !removeFlashcardMutation.variables?.fromFlashcardsView
        ? "Removing flashcard…"
        : "";
  const flashcardsPendingMessage =
    removeFlashcardMutation.isPending && removeFlashcardMutation.variables?.fromFlashcardsView
      ? "Removing flashcard…"
      : "";
  const historyError =
    historyActionError ??
    (isSignedIn && historyQuery.error
      ? getErrorMessage(historyQuery.error, "Unable to load history.")
      : null);
  const flashcardsError =
    flashcardsActionError ??
    (isSignedIn && flashcardsQuery.error
      ? getErrorMessage(flashcardsQuery.error, "Unable to load flashcards.")
      : null);
  const showImportPrompt =
    isSignedIn && guestStoreHasContent(guestStore) && !dismissedImportPrompt;
  const guestLookupLimitReached =
    !isSignedIn && guestStore.history.length >= GUEST_HISTORY_LIMIT;
  const guestLookupLimitMessage = `Guest mode allows up to ${GUEST_HISTORY_LIMIT} lookups. Delete one from history or sign in to keep defining words.`;

  function renderHighlightedSentence(phraseText: string, targetText: string) {
    const marked = getPreviewParts(phraseText);
    if (marked) {
      return (
        <span>
          {marked.before}
          <span className="home-preview-mark">{marked.marked}</span>
          {marked.after}
        </span>
      );
    }

    const index = phraseText.toLowerCase().indexOf(targetText.toLowerCase());
    if (index === -1 || !targetText.trim()) {
      return <span>{phraseText}</span>;
    }

    const before = phraseText.slice(0, index);
    const match = phraseText.slice(index, index + targetText.length);
    const after = phraseText.slice(index + targetText.length);

    return (
      <span>
        {before}
        <span className="home-preview-mark">{match}</span>
        {after}
      </span>
    );
  }

  function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();

    if (guestLookupLimitReached) {
      setError(guestLookupLimitMessage);
      return;
    }

    defineMutation.mutate({
      phrase,
      targetWord: targetWord ?? undefined,
    });
  }

  function handleAddFlashcard(item: HistoryItem) {
    setHistoryActionError(null);
    setFlashcardsActionError(null);

    if (isSignedIn) {
      addFlashcardMutation.mutate(item);
      return;
    }

    const next = addGuestFlashcard(guestStore, item.id);
    if (!next.ok) {
      setHistoryActionError(
        next.reason === "LIMIT_REACHED"
          ? `Guest flashcards are capped at ${GUEST_FLASHCARD_LIMIT}. Sign in to keep more.`
          : "Unable to add flashcard.",
      );
      return;
    }

    updateGuestStore(next.store);
  }

  function handleRemoveFlashcard({
    flashcardId,
    historyId,
    fromFlashcardsView,
  }: {
    flashcardId: string;
    historyId?: string;
    fromFlashcardsView?: boolean;
  }) {
    setHistoryActionError(null);
    setFlashcardsActionError(null);

    if (isSignedIn) {
      removeFlashcardMutation.mutate({
        flashcardId,
        historyId,
        fromFlashcardsView,
      });
      return;
    }

    updateGuestStore(removeGuestFlashcard(guestStore, flashcardId));
    setExpandedFlashcardId((current) => (current === flashcardId ? null : current));
  }

  function handleDeleteHistory({ historyId, flashcardId }: { historyId: string; flashcardId?: string }) {
    setHistoryActionError(null);
    setFlashcardsActionError(null);

    if (isSignedIn) {
      deleteHistoryMutation.mutate({ historyId, flashcardId });
      return;
    }

    const next = deleteGuestHistory(guestStore, historyId);
    updateGuestStore(next.store);
    if (next.store.history.length < GUEST_HISTORY_LIMIT) {
      setError((current) => (current === guestLookupLimitMessage ? null : current));
    }
    if (flashcardId) {
      setExpandedFlashcardId((current) =>
        current && next.removedFlashcardIds.includes(current) ? null : current,
      );
    }
  }

  function handleExportToAnki() {
    setFlashcardsActionError(null);
    setShowAnkiHelp(false);
    try {
      const tsv = serializeAnkiTsv(flashcards);
      if (!tsv) {
        setFlashcardsActionError("No saved words to export.");
        return;
      }

      const file = new Blob([tsv], { type: "text/tab-separated-values;charset=utf-8" });
      const link = document.createElement("a");
      link.download = "danci.tsv";
      const url = URL.createObjectURL(file);
      try {
        link.href = url;
        document.body.appendChild(link);
        link.click();
        setShowAnkiHelp(true);
      } finally {
        link.remove();
        // Safari may still be opening the download when the click returns.
        window.setTimeout(() => URL.revokeObjectURL(url), 60_000);
      }
    } catch {
      setFlashcardsActionError("Couldn’t download your flashcards. Please try again.");
    }
  }

  function changeView(view: ActiveView) {
    if (view !== activeView) {
      setManagedView(null);
      if (view === "flashcards" && isSignedIn) {
        void flashcardsQuery.refetch();
      }
    }
    setActiveView(view);
  }

  function toggleManage(view: ManageableView) {
    setManagedView((current) => (current === view ? null : view));
  }

  function handleImportGuestData() {
    const payload = normalizeGuestImportPayload(guestStore);
    if (!guestStoreHasContent(payload)) {
      setDismissedImportPrompt(true);
      return;
    }

    importGuestDataMutation.mutate(payload);
  }

  return (
    <section className="home-workspace min-w-0">
      <div className="rounded-2xl border border-slate-200/85 bg-white/75 p-3 text-sm text-slate-700 shadow-[0_1px_2px_rgba(15,23,42,0.04)]">
        {isSignedIn ? (
          showImportPrompt ? (
            <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
              <div>
                <p className="font-semibold text-slate-800">Import your guest work</p>
                <p className="mt-1 text-sm text-slate-600">
                  Local lookups and flashcards are ready to move into this account.
                </p>
              </div>
              <div className="flex gap-2">
                <Button
                  type="button"
                  size="sm"
                  className="rounded-xl"
                  disabled={importGuestDataMutation.isPending}
                  onClick={handleImportGuestData}
                >
                  {importGuestDataMutation.isPending ? "Importing..." : "Import Data"}
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  className="rounded-xl"
                  disabled={importGuestDataMutation.isPending}
                  onClick={() => {
                    setDismissedImportPrompt(true);
                  }}
                >
                  Dismiss
                </Button>
              </div>
            </div>
          ) : (
            <p>
              Account mode is live. New lookups sync to your private history and flashcards.
            </p>
          )
        ) : (
          <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
            <div>
              <p className="font-semibold text-slate-800">Start defining immediately</p>
              <p className="mt-1 text-sm text-slate-600">
                Guest mode allows up to {GUEST_HISTORY_LIMIT} lookups and{" "}
                {GUEST_FLASHCARD_LIMIT} flashcards on this device.
              </p>
            </div>
            <Button asChild size="sm" variant="outline" className="rounded-xl">
              <Link href="/sign-in?callbackURL=/">Sign In To Sync</Link>
            </Button>
          </div>
        )}
      </div>

      {importGuestDataMutation.error ? (
        <p className="mt-4 rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-700">
          {getErrorMessage(importGuestDataMutation.error, "Unable to import guest data.")}
        </p>
      ) : null}

      <div className="mt-4 w-full rounded-2xl border border-slate-200 bg-white/80 p-1.5 shadow-[0_1px_2px_rgba(15,23,42,0.04)] sm:p-2">
        <div className="grid grid-cols-3 gap-1">
          <Button
            type="button"
            size="lg"
            variant={activeView === "define" ? "default" : "ghost"}
            className="h-10 rounded-xl px-2 text-sm font-semibold sm:h-11 sm:text-base"
            onClick={() => changeView("define")}
          >
            Define
          </Button>
          <Button
            type="button"
            size="lg"
            variant={activeView === "history" ? "default" : "ghost"}
            className="h-10 rounded-xl px-2 text-sm font-semibold sm:h-11 sm:text-base"
            onClick={() => changeView("history")}
          >
            History
          </Button>
          <Button
            type="button"
            size="lg"
            variant={activeView === "flashcards" ? "default" : "ghost"}
            className="h-10 rounded-xl px-2 text-sm font-semibold sm:h-11 sm:text-base"
            onClick={() => changeView("flashcards")}
          >
            Flashcards
          </Button>
        </div>
      </div>

      {activeView === "define" ? (
        <>
          <form className="mt-4 flex flex-col gap-3" onSubmit={onSubmit}>
            <div className="home-input-row">
              <textarea
                id="phrase"
                name="phrase"
                ref={phraseTextareaRef}
                rows={3}
                placeholder="Type a sentence. You can mark a word like *esoteric* or tap one below."
                autoComplete="off"
                className="home-textarea"
                value={phrase}
                onChange={(event) => {
                  const nextPhrase = event.target.value;
                  const nextSentence = stripMarkers(nextPhrase);

                  setPhrase(nextPhrase);
                  setSelectedWord((current) => {
                    if (!current) {
                      return current;
                    }

                    const hasWord = tokenizeSelectableSentence(nextSentence).some(
                      (segment) =>
                        segment.normalizedWord?.toLowerCase() === current.toLowerCase(),
                    );

                    return hasWord ? current : null;
                  });
                  adjustTextareaHeight(event.target);
                }}
                disabled={isLoading}
              />
              <Button
                type="submit"
                className="home-submit-button h-12 shrink-0 rounded-xl"
                disabled={isLoading || guestLookupLimitReached}
              >
                {isLoading ? "Defining..." : "Define"}
              </Button>
            </div>

            {guestLookupLimitReached ? (
              <div className="rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-900">
                {guestLookupLimitMessage}{" "}
                <Link href="/sign-in?callbackURL=/" className="font-semibold underline">
                  Sign in
                </Link>
                .
              </div>
            ) : null}

            {mirroredSentence.trim() ? (
              <div className="home-preview">
                <h2 className="home-preview-label">Context</h2>
                <div className="home-preview-text">
                  {selectableSentence.map((segment, index) => {
                    if (!segment.selectable || !segment.normalizedWord) {
                      return <span key={`${segment.text}-${index}`}>{segment.text}</span>;
                    }

                    const isActive =
                      segment.normalizedWord.toLowerCase() === targetWord?.toLowerCase();

                    return (
                      <button
                        key={`${segment.text}-${index}`}
                        type="button"
                        className={`home-preview-word${isActive ? " is-active" : ""}`}
                        onClick={() => {
                          setSelectedWord((current) =>
                            current?.toLowerCase() === segment.normalizedWord?.toLowerCase()
                              ? null
                              : segment.normalizedWord ?? null,
                          );
                        }}
                      >
                        {segment.text}
                      </button>
                    );
                  })}
                </div>
              </div>
            ) : null}
          </form>

          {error ? (
            <p className="mt-4 rounded-md border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-700">
              {error}
            </p>
          ) : null}

          {result ? (
            <div className="home-result">
              {result.structured ? (
                <>
                  <div className="home-result-block mt-[14px] first:mt-0">
                    <div className="home-result-label">Word</div>
                    <div className="home-result-word">{result.structured.word}</div>
                  </div>

                  <div className="home-result-block mt-[14px] first:mt-0">
                    <div className="home-result-label">Meaning</div>
                    <div className="leading-[1.6]">{result.structured.meaning}</div>
                  </div>

                  <div className="home-result-block mt-[14px] first:mt-0">
                    <div className="home-result-label">More Use Cases Alike</div>
                    <ul className="home-result-list">
                      {result.structured.examples.map((example, index) => (
                        <li key={`${example}-${index}`} className="mb-[6px]">
                          {example}
                        </li>
                      ))}
                    </ul>
                  </div>
                </>
              ) : (
                <div className="home-result-block mt-[14px] first:mt-0">
                  <div className="home-result-label">Result</div>
                  <div className="leading-[1.6]">
                    {result.fallbackText ??
                      result.definition?.meaning ??
                      "No structured result available."}
                  </div>
                </div>
              )}
            </div>
          ) : null}
        </>
      ) : null}

      {activeView === "history" ? (
        <section className="mt-4 min-w-0 rounded-2xl border border-slate-200/85 bg-white/75 p-3 sm:p-4">
          <div className="flex flex-col items-start justify-between gap-2 sm:flex-row sm:items-center sm:gap-3">
            <div>
              <p className="home-result-label !mb-1">Recent Lookups</p>
              <p className="text-sm text-slate-600">
                {isSignedIn
                  ? "Your saved sentences and meanings."
                  : `Guest mode allows up to ${GUEST_HISTORY_LIMIT} lookups on this device.`}
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              {historyItems.length > 0 || isManagingHistory ? (
                <Button
                  type="button"
                  variant={isManagingHistory ? "default" : "outline"}
                  className="h-11 min-w-[5.5rem] rounded-xl"
                  aria-expanded={isManagingHistory}
                  aria-controls="history-list"
                  ref={historyManageButtonRef}
                  onClick={() => toggleManage("history")}
                >
                  {isManagingHistory ? "Done" : "Manage"}
                </Button>
              ) : null}
            </div>
          </div>

          <p role="status" className="sr-only">{historyPendingMessage}</p>

          {historyError ? (
            <p role="alert" className="mt-3 rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-700">
              {historyError}
            </p>
          ) : null}

          {isHistoryLoading ? (
            <p role="status" className="mt-3 text-sm text-slate-600">Loading history...</p>
          ) : null}

          {!isHistoryLoading && historyItems.length === 0 ? (
            <p className="mt-3 text-sm text-slate-600">No history yet. Define a phrase to start.</p>
          ) : null}

          <div id="history-list" className="mt-3 flex flex-col gap-3">
            {historyItems.map((item) => {
              const isAdding =
                isSignedIn &&
                addFlashcardMutation.isPending &&
                addFlashcardMutation.variables?.id === item.id;
              const isRemoving =
                isSignedIn &&
                removeFlashcardMutation.isPending &&
                (removeFlashcardMutation.variables?.historyId === item.id ||
                  (item.flashcard !== null &&
                    removeFlashcardMutation.variables?.flashcardId === item.flashcard.id));
              const isDeleting =
                isSignedIn &&
                deleteHistoryMutation.isPending &&
                deleteHistoryMutation.variables?.historyId === item.id;

              return (
                <article
                  key={item.id}
                  className="min-w-0 rounded-2xl border border-slate-200 bg-white px-3.5 py-3 shadow-[0_1px_2px_rgba(15,23,42,0.04)] sm:px-4 sm:py-3.5"
                >
                  <div
                    className={
                      isManagingHistory
                        ? "grid min-w-0 grid-cols-1 gap-3 sm:grid-cols-[minmax(0,1fr)_auto] sm:items-center"
                        : "min-w-0"
                    }
                  >
                    <div className="min-w-0 flex-1">
                      <p className="text-sm leading-[1.6] [overflow-wrap:anywhere] text-slate-700">
                        {renderHighlightedSentence(item.phraseInput, item.targetText)}
                      </p>
                      <p className="mt-1 text-sm leading-[1.5] [overflow-wrap:anywhere] text-slate-500 sm:truncate">
                        {item.resultPreview ?? "Meaning unavailable."}
                      </p>
                    </div>
                    {isManagingHistory ? (
                      <div className="flex min-w-0 w-full flex-wrap gap-2 sm:w-auto sm:flex-nowrap">
                        <Button
                          type="button"
                          size="sm"
                          variant={item.flashcard ? "secondary" : "outline"}
                          className="h-auto min-h-9 flex-1 rounded-xl py-2 leading-tight whitespace-normal aria-disabled:cursor-not-allowed aria-disabled:opacity-50 sm:min-w-32 sm:flex-none"
                          aria-disabled={isAdding || isRemoving || isDeleting}
                          aria-busy={isAdding || isRemoving}
                          onClick={() => {
                            if (isAdding || isRemoving || isDeleting) {
                              return;
                            }
                            if (item.flashcard) {
                              handleRemoveFlashcard({
                                flashcardId: item.flashcard.id,
                                historyId: item.id,
                              });
                              return;
                            }

                            handleAddFlashcard(item);
                          }}
                        >
                          {item.flashcard ? "Added" : "Add Flashcard"}
                        </Button>
                        <Button
                          type="button"
                          size="sm"
                          variant="outline"
                          className="h-auto min-h-9 flex-1 rounded-xl py-2 leading-tight whitespace-normal sm:flex-none"
                          disabled={isAdding || isRemoving || isDeleting}
                          aria-busy={isDeleting}
                          data-row-remove
                          onClick={(event) => {
                            focusAfterRowRemoval(event.currentTarget, historyManageButtonRef.current);
                            handleDeleteHistory({
                              historyId: item.id,
                              flashcardId: item.flashcard?.id,
                            });
                          }}
                        >
                          Delete
                        </Button>
                      </div>
                    ) : null}
                  </div>
                </article>
              );
            })}
          </div>

          {!isSignedIn && historyItems.length >= GUEST_HISTORY_LIMIT ? (
            <p className="mt-4 text-sm text-slate-600">
              You have reached the guest lookup limit. Tap Manage to delete a lookup or sign in to keep going.
            </p>
          ) : null}

          {isSignedIn && historyQuery.hasNextPage ? (
            <div className="mt-4">
              <Button
                type="button"
                variant="outline"
                className="w-full sm:w-auto"
                disabled={isHistoryLoadingMore}
                onClick={() => {
                  void historyQuery.fetchNextPage();
                }}
              >
                {isHistoryLoadingMore ? "Loading..." : "Load More"}
              </Button>
            </div>
          ) : null}
        </section>
      ) : null}

      {activeView === "flashcards" ? (
        <section className="mt-4 min-w-0 rounded-2xl border border-slate-200/85 bg-white/75 p-3 sm:p-4">
          <div className="flex flex-col items-start justify-between gap-2 sm:flex-row sm:items-center sm:gap-3">
            <div>
              <p className="home-result-label !mb-1">Flashcards</p>
              <p className="text-sm text-slate-600">
                {isSignedIn
                  ? "Tap a word to reveal its saved content."
                  : `Guest mode can keep up to ${GUEST_FLASHCARD_LIMIT} flashcards.`}
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              {flashcards.length > 0 || isManagingFlashcards ? (
                <Button
                  type="button"
                  variant="outline"
                  className="h-11 rounded-xl"
                  disabled={!canExport || flashcards.length === 0}
                  onClick={handleExportToAnki}
                >
                  Export to Anki
                </Button>
              ) : null}
              {flashcards.length > 0 || isManagingFlashcards ? (
                <Button
                  type="button"
                  variant={isManagingFlashcards ? "default" : "outline"}
                  className="h-11 min-w-[5.5rem] rounded-xl"
                  aria-expanded={isManagingFlashcards}
                  aria-controls="flashcards-list"
                  ref={flashcardsManageButtonRef}
                  onClick={() => toggleManage("flashcards")}
                >
                  {isManagingFlashcards ? "Done" : "Manage"}
                </Button>
              ) : null}
            </div>
          </div>

          <p role="status" className="sr-only">{flashcardsPendingMessage}</p>

          {showAnkiHelp && flashcards.length > 0 ? (
            <p role="status" className="mt-3 text-sm leading-relaxed text-slate-700">
              In Anki, create or select the <strong>Danci</strong> deck. Import{" "}
              <strong>danci.tsv</strong> as <strong>Basic</strong> with HTML enabled.
              Choose <strong>Note type and deck</strong> for Match scope and{" "}
              <strong>Ignore</strong> for Existing notes to avoid changing any cards.
              Each snapshot keeps one card per word, regardless of capitalization or meaning.
            </p>
          ) : null}

          {flashcardsError ? (
            <p
              role="alert"
              className="mt-3 rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-700"
            >
              {flashcardsError}
            </p>
          ) : null}

          {isFlashcardsLoading ? (
            <p role="status" className="mt-3 text-sm text-slate-600">Loading flashcards...</p>
          ) : null}

          {!isFlashcardsLoading && flashcards.length === 0 ? (
            <p className="mt-3 text-sm text-slate-600">No flashcards yet. Add one from history.</p>
          ) : null}

          <div id="flashcards-list" className="mt-3 flex flex-col gap-3">
            {flashcards.map((card) => {
              const isExpanded = expandedFlashcardId === card.id;
              const isRemoving =
                isSignedIn &&
                removeFlashcardMutation.isPending &&
                removeFlashcardMutation.variables?.flashcardId === card.id;

              return (
                <article
                  key={card.id}
                  className="min-w-0 rounded-2xl border border-slate-200 bg-white px-3.5 py-3 shadow-[0_1px_2px_rgba(15,23,42,0.04)] sm:px-4 sm:py-3.5"
                >
                  <div className="flex items-start justify-between gap-3 sm:items-center">
                    <button
                      type="button"
                      className="min-w-0 flex-1 text-left"
                      onClick={() => {
                        setExpandedFlashcardId((current) => (current === card.id ? null : card.id));
                      }}
                    >
                      <p className="text-lg font-semibold [overflow-wrap:anywhere] text-slate-800">
                        {card.term}
                      </p>
                    </button>
                    {isManagingFlashcards ? (
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        className="h-8 shrink-0 rounded-xl px-3 text-xs whitespace-nowrap sm:text-sm"
                        disabled={isRemoving}
                        aria-busy={isRemoving}
                        data-row-remove
                        onClick={(event) => {
                          focusAfterRowRemoval(event.currentTarget, flashcardsManageButtonRef.current);
                          handleRemoveFlashcard({
                            flashcardId: card.id,
                            historyId: card.lookupHistoryId ?? undefined,
                            fromFlashcardsView: true,
                          });
                        }}
                      >
                        Remove
                      </Button>
                    ) : null}
                  </div>

                  {isExpanded && card.content ? (
                    <div className="mt-2.5 border-t border-slate-200 pt-2.5">
                      {card.content.structured ? (
                        <div className="home-result">
                          <div className="home-result-block mt-[14px] first:mt-0">
                            <div className="home-result-label">Word</div>
                            <div className="home-result-word">{card.content.structured.word}</div>
                          </div>

                          <div className="home-result-block mt-[14px] first:mt-0">
                            <div className="home-result-label">Meaning</div>
                            <div className="leading-[1.6]">{card.content.structured.meaning}</div>
                          </div>

                          <div className="home-result-block mt-[14px] first:mt-0">
                            <div className="home-result-label">More Use Cases Alike</div>
                            <ul className="home-result-list">
                              {card.content.structured.examples.map((example, index) => (
                                <li key={`${example}-${index}`} className="mb-[6px]">
                                  {example}
                                </li>
                              ))}
                            </ul>
                          </div>
                        </div>
                      ) : (
                        <div className="home-result">
                          <div className="home-result-block mt-[14px] first:mt-0">
                            <div className="home-result-label">Word</div>
                            <div className="home-result-word">
                              {card.content.word ?? card.content.targetText}
                            </div>
                          </div>
                          <div className="home-result-block mt-[14px] first:mt-0">
                            <div className="home-result-label">Meaning</div>
                            <div className="leading-[1.6]">
                              {card.content.fallbackText ??
                                card.content.definition?.meaning ??
                                card.content.resultPreview ??
                                "No saved content available."}
                            </div>
                          </div>
                          {card.content.definition?.examples.length ? (
                            <div className="home-result-block mt-[14px] first:mt-0">
                              <div className="home-result-label">More Use Cases Alike</div>
                              <ul className="home-result-list">
                                {card.content.definition.examples.map((example, index) => (
                                  <li key={`${example}-${index}`} className="mb-[6px]">
                                    {example}
                                  </li>
                                ))}
                              </ul>
                            </div>
                          ) : null}
                        </div>
                      )}

                      <div className="mt-3">
                        <p className="home-result-label">Original Sentence</p>
                        <p className="text-sm leading-[1.6] [overflow-wrap:anywhere] text-slate-700">
                          {renderHighlightedSentence(
                            card.content.phraseInput,
                            card.content.targetText,
                          )}
                        </p>
                      </div>
                    </div>
                  ) : null}
                </article>
              );
            })}
          </div>

          {!isSignedIn ? (
            <div className="mt-4 rounded-xl border border-slate-200 bg-slate-50/80 px-3 py-2 text-sm text-slate-600">
              Sign in when you want synced flashcards and storage beyond {GUEST_FLASHCARD_LIMIT}.
            </div>
          ) : null}
        </section>
      ) : null}
    </section>
  );
}
