# /next pages: required rules

- Build only from the kit (`components/kit/`, listed in its `README.md`).
  If the kit lacks something, add it to the kit first. Lint refuses
  `components/ui/*` here.
- Compare the new page with the old one side by side in the running app
  (wide, 1024px and phone width) before saying it's done. Anything the old
  page had that the new one lacks is a bug unless the design owner dropped it.
- The reference implementation is `app/next/llm/proxy/`.
