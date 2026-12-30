import type { WorkAdapter } from "../src/index.js";

export const ME = "me";

/** An adapter that knows its own account. Comments without an author count as its own. */
export function signed<T extends WorkAdapter>(adapter: T): T {
  return {
    ...adapter,
    currentUserId: async () => ME,
    listComments: async (...args: Parameters<NonNullable<WorkAdapter["listComments"]>>) => {
      const page = await adapter.listComments!(...args);
      return { ...page, items: page.items.map((comment) => ({ author: { id: ME, displayName: "Me", provider: adapter.provider }, ...comment })) };
    },
  };
}
