import { loader } from "fumadocs-core/source";
import { pageSchema } from "fumadocs-core/source/schema";
import { defineDocs } from "fumadocs-mdx/macro";
import { z } from "zod";

const docs = defineDocs({
  dir: "content/docs",
  docs: {
    schema: pageSchema.extend({
      seoTitle: z.string().optional(),
      keywords: z.array(z.string()).optional(),
    }),
  },
});

export const source = loader(docs.toFumadocsSource(), {
  baseUrl: "/docs",
});
