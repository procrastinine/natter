# Natter

Natter is an LLM "playground" that gives the user many tools for controlling the context, API parameters, providers, and conversation structure. I built it explicitly for raw input -> output you can inspect with convenient controls (for me) for viewing and editing everything I want.

Natter is unlike most frontends in that it actually uses what browsers were developed for, which is navigation. For example, chats, branches, and attachments are navigable with URLs and the usual tabs/back/foward/middle click, the storage is local IndexedDB (so no server, static page, information stays private), etc. This makes it easier to compare LLM outputs under the same conditions, and it's just a lot more convenient to have as many views as you want...

[Try it →](https://procrastinine.github.io/natter/)

![A demo conversation in Natter with reasoning and sampling controls open](docs/natter-playground.png)

# Some motivation

There are some relatively specific features that I could not get from other frontends, so I decided to build my own because it's easy with agents now anyways. Some gripes:
- Privacy: no, API LLMs are not the most private things in the world, but some things are more not-private than others. For example, Google can ban your entire account (including Gmail and Drive) for arbitrary reasons including things relating to Gemini (and including trivial things like payment issues), so it is better to go through a model router where at least the providers don't directly get to see who you are and ban you for whatever they make up.
  - I used to recommend OpenRouter. However, it has step by step gotten worse for privacy. First, there was "Anonymous Input Categorization" which is basically prompt logging, and infuriatingly, they didn't tell you what this applied to. Then, gradually, more and more commercial LLMs (e.g. Anthropic, Google, and Meta) started having "requires user ID" for OpenRouter requests which partially defeats the purpose of using it. Next, they got bought by Stripe which among other things is so privacy-friendly that it logs your IP address and gives that to its merchants as you pay. Then more recently, they started "CSAM Screening" which is now not only prompt logging but also explicitly in "ZDR" requests, and explicitly "a human can review them". Overall, I do not like it for privacy anymore.
  - Recently, I have been finding NanoGPT much better because it has none of this crap. Like OpenRouter before, there is a large user base that your prompts are mixed with, you can see what data retention different providers have and control it granularly, you can pay for it with crypto that needs no real name or address, and there is still the convenience that you can access pretty much any current LLM you want with a single key. NanoGPT doesn't even require an actual account.
  - The specific thing I wanted to solve in this regard is that I couldn't find a frontend that scraped live data from NanoGPT/OpenRouter to show exactly what providers had what amount of privacy, and then easily choose a custom list.
- API parameters: similarly, many frontends expose some blanket list of parameters, which may or may not be complete, and also may or may not apply for any specific model and provider. For example: for caching Claude models, I could find _no_ frontend that had an easy GUI option for the breakpoint and TTL option; and for many frontends, what specific sampling parameters are supported on what specific model are just "haha, pass it in". For natter on NanoGPT/OpenRouter specifically, there is a per-provider discovery of exactly what parameters (or context lengths, or whatever) are supported, and the UI dynamically updates to show only those. It also supports prefill which I have really not seen other UIs do...
- The interface itself (browser): browsers are so nice in terms of navigation. You can use different tabs, URLs, the back button, clicking on links in new tabs, etc etc etc, but I have not seen _any_ frontend, even browser ones, really take advantage of this. So natter has a full URL for every chat, branch, attachment, etc, you can use the back button or middle click on basically anything, you can view the same chat on different tabs to copy and paste and whatever, you basically have the full freedom of the browser. Furthermore, needing a server to host literal javascript calls is completely unnecessary, so natter needs no server at all and can just be run through e.g. GitHub pages or any static file, with everything saved in IndexedDB. For any remote users, this means that no data is sent other than for required LLM API calls.
- Context and editability: okay I actually never super liked the "chat" model. In an ideal world, I would have liked to build a frontend for text completions as just a canvas of text with breakpoints you can edit context in, but I have found very few base models hosted anywhere (e.g. DeepSeek v4 Pro base exists, but no one hosts it because it's not economically viable and now it's just AGENTS AGENTS AGENTS RL'd to hell with responses). But regardless, the purpose of natter is to play with raw context and responses, so you can edit absolutely anything, you can edit messages and responses in place, you can edit reasoning, you can edit the message tree, you can pretend you sent a message and an LLM responded, you just get full editability and context control. I see it almost as a "context control IDE" except that the chat format is what every API uses so I am forced into adopting it.
- Maybe as a futile last resistance against the chat format, at the very least, I am not going to use stupid chat bubbles. Text is properly displayed with a proper centering and a proper width so you can actually read it, and you can collapse it from any point by clicking the icon that follows you from the left; you can also hide all UI elements by clicking a focus mode button. I wanted it so that it would be a pleasant experience even if you were reading a novel on this.

# Therefore, what I implemented

- SPA with IndexedDB
- Browser-native navigation
- Full control of both API parameters and context, with presets you can save
- Lots of edit tools for messages, reasoning, and a tree view
- Compatibility with most things (arbitrary OpenAI-compatible chat completions API, OpenAI Responses API, Anthropic Messages API, Gemini native API), including switching between them, including preserving reasoning between them
- Standard features like attachments, folders, tags, search, export, context estimation, etc
- **It is a playground! Do not expect agentic stuff (even though it supports provider tools), this is for testing and having fun with raw model inputs/outputs**

# Run locally

Use the Node.js version in [.node-version](.node-version) and the pnpm version in
[package.json](package.json).

```sh
pnpm install --frozen-lockfile
pnpm dev
```

Run `pnpm build` to create a static site in `dist/`, or `pnpm preview` to build and
serve it locally.

# Technologies, which I am sure are going to suffer from supply chain attacks. Therefore I do all my development on a VPS and publish to GitHub pages so this crap doesn't touch my computer

Node.js · React 19 · Vite 8 · TypeScript 7 native compiler (TypeScript 6 compatibility API for semantic tooling) · Tailwind v4 · Dexie (IndexedDB) · Zustand · TanStack Virtual · hand-rolled `fetch` + SSE · Biome · Vitest · Playwright

# License

Natter is licensed under the [MIT License](LICENSE).

Inter 4.1 and Source Serif 4.005 are bundled and served locally, with no external
font service or installed-font lookup. Inter is the default; Serif is available
in Appearance. Both families use the SIL Open Font License; see the notices for
[Inter](public/fonts/inter/OFL.txt) and [Source Serif](public/fonts/source-serif/OFL.txt).
