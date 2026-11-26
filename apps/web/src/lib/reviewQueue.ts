import { useQuery } from "@tanstack/react-query";
import { api } from "../api";

/**
 * The review queue, computed by the server (documents whose current version still
 * has values to review, in list order). next/prev are relative to `currentId`
 * and wrap, so "Next" always lands on work until the queue is empty.
 * Keyed under ["documents"] so every review/upload invalidation refreshes it.
 */
export function useReviewQueue(currentId?: string) {
  const { data } = useQuery({
    queryKey: ["documents", "queue", currentId ?? null],
    queryFn: () => api.reviewQueue(currentId),
  });
  return {
    loaded: !!data,
    remainingDocs: data?.remainingDocs ?? 0,
    remainingValues: data?.remainingValues ?? 0,
    first: data?.first ?? null,
    next: data?.next ?? null,
    prev: data?.prev ?? null,
  };
}
