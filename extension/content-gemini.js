(function() {
	//#region src/reply-sources.ts
	const NOTE_OPEN$1 = String.fromCharCode(58128);
	const NOTE_CLOSE$1 = String.fromCharCode(58129);
	const MAX_TITLE_LENGTH = 300;
	const MAX_URL_LENGTH = 2048;
	function isWebAddress(value) {
		if (typeof value !== "string" || value.length > MAX_URL_LENGTH) return false;
		try {
			const url = new URL(value);
			return (url.protocol === "https:" || url.protocol === "http:") && !url.username && !url.password;
		} catch {
			return false;
		}
	}
	function webAddress(value) {
		return isWebAddress(value) ? new URL(value.trim()).href : "";
	}
	function cleanTitle(value) {
		if (typeof value !== "string") return "";
		return Array.from(value.replace(/\s+/g, " ").trim()).slice(0, MAX_TITLE_LENGTH).join("");
	}
	var ReplySources = class {
		list = [];
		numbers = /* @__PURE__ */ new Map();
		add(url, title) {
			const link = webAddress(url);
			const name = cleanTitle(title);
			if (!link && !name) return null;
			const key = link || `title:${name.toLowerCase()}`;
			const known = this.numbers.get(key);
			if (known !== void 0) {
				const source = this.list[known - 1];
				if (!source.title && name && name !== link) source.title = name;
				return known;
			}
			this.list.push({
				title: name === link ? "" : name,
				url: link
			});
			this.numbers.set(key, this.list.length);
			return this.list.length;
		}
		numberOf(url) {
			const link = webAddress(url);
			return link ? this.numbers.get(link) ?? null : null;
		}
		note(numbers) {
			const cited = [...new Set(numbers.filter((number) => typeof number === "number" && number >= 1 && number <= this.list.length))];
			return cited.length > 0 ? `${NOTE_OPEN$1}${cited.join(",")}${NOTE_CLOSE$1}` : "";
		}
		get size() {
			return this.list.length;
		}
	};
	function replyExtras(thinking, sources) {
		const extras = {};
		const trimmed = thinking.replace(/^(?:[ \t]*\n)+/, "").trimEnd();
		if (trimmed) extras.thinking = trimmed;
		if (sources.size > 0) extras.sources = sources.list.map((source) => ({ ...source }));
		return extras;
	}
	//#endregion
	//#region src/message-metadata.ts
	const EARLIEST_TIME = Date.UTC(2e3, 0, 1);
	const LATEST_TIME = Date.UTC(2200, 0, 1);
	function plausibleTime(time) {
		return Number.isFinite(time) && time >= EARLIEST_TIME && time < LATEST_TIME ? Math.round(time) : void 0;
	}
	function timeFromSeconds(value) {
		const seconds = typeof value === "string" && /^\d+(?:\.\d+)?$/.test(value.trim()) ? Number(value) : value;
		if (typeof seconds !== "number" || !Number.isFinite(seconds) || seconds <= 0) return;
		return plausibleTime(seconds < 1e11 ? seconds * 1e3 : seconds);
	}
	function timeFromSecondsAndNanos(value) {
		if (!Array.isArray(value) || typeof value[0] !== "number") return;
		const nanos = typeof value[1] === "number" && Number.isFinite(value[1]) ? value[1] : 0;
		return timeFromSeconds(value[0] + nanos / 1e9);
	}
	const NOT_A_MODEL = /* @__PURE__ */ new Set([
		"auto",
		"default",
		"unknown",
		"none",
		"null"
	]);
	function modelName(value) {
		if (typeof value !== "string") return;
		const name = value.trim();
		return /^[\p{L}\p{N}][\p{L}\p{N} ._:/()+-]{0,79}$/u.test(name) && !NOT_A_MODEL.has(name.toLowerCase()) ? name : void 0;
	}
	function messageMetadata(time, model) {
		return {
			...time !== void 0 ? { time } : {},
			...model ? { model } : {}
		};
	}
	//#endregion
	//#region src/gemini-conversation.ts
	const GEMINI_READ_CONVERSATION_RPC = "hNvQHb";
	const PAGE_TURNS = 10;
	const UNEXPECTED_FORMAT_ERROR = "Gemini returned an unexpected conversation format.";
	function isRecord(value) {
		return typeof value === "object" && value !== null && !Array.isArray(value);
	}
	function stringValue(value) {
		return typeof value === "string" ? value : void 0;
	}
	function at(value, ...path) {
		let current = value;
		for (const index of path) {
			if (!Array.isArray(current)) return;
			current = current[index];
		}
		return current;
	}
	function getGeminiAccountPrefix(pathname) {
		return pathname.match(/^\/u\/\d+(?=\/)/)?.[0] ?? "";
	}
	const PAGE_TOKEN_PATTERNS = {
		at: /"SNlM0e":\s*"([^"\\]{1,1024})"/,
		buildLabel: /"cfb2h":\s*"([^"\\]{1,256})"/,
		sessionId: /"FdrFJe":\s*"(-?\d{1,32})"/,
		language: /"TuX5cc":\s*"([A-Za-z]{2,3}(?:[-_][A-Za-z0-9]{1,8}){0,3})"/
	};
	function readGeminiPageTokens(source) {
		const token = source.match(PAGE_TOKEN_PATTERNS.at)?.[1];
		if (!token) return null;
		return {
			at: token,
			buildLabel: source.match(PAGE_TOKEN_PATTERNS.buildLabel)?.[1] ?? null,
			sessionId: source.match(PAGE_TOKEN_PATTERNS.sessionId)?.[1] ?? null,
			language: source.match(PAGE_TOKEN_PATTERNS.language)?.[1] ?? null
		};
	}
	function buildGeminiReadRequest(request) {
		const rpcConversationId = request.conversationId.startsWith("c_") ? request.conversationId : `c_${request.conversationId}`;
		return buildBatchRequest(GEMINI_READ_CONVERSATION_RPC, request, [
			rpcConversationId,
			PAGE_TURNS,
			request.cursor,
			1,
			[1],
			[4],
			null,
			1
		]);
	}
	function buildBatchRequest(rpcId, request, args) {
		const params = new URLSearchParams({
			rpcids: rpcId,
			"source-path": request.sourcePath
		});
		if (request.tokens.buildLabel) params.set("bl", request.tokens.buildLabel);
		if (request.tokens.sessionId) params.set("f.sid", request.tokens.sessionId);
		params.set("hl", request.tokens.language ?? "en");
		params.set("_reqid", String(request.requestId));
		params.set("rt", "c");
		const body = new URLSearchParams({
			"f.req": JSON.stringify([[[
				rpcId,
				JSON.stringify(args),
				null,
				"generic"
			]]]),
			at: request.tokens.at
		});
		return {
			path: `${request.accountPrefix}/_/BardChatUi/data/batchexecute?${params.toString()}`,
			body: body.toString()
		};
	}
	function getResponseChunks(text) {
		const body = text.replace(/^\)\]\}'/, "");
		const chunks = [];
		for (const line of body.split("\n")) {
			const trimmed = line.trim();
			if (!trimmed.startsWith("[")) continue;
			try {
				chunks.push(JSON.parse(trimmed));
			} catch {}
		}
		if (chunks.length === 0) try {
			chunks.push(JSON.parse(body));
		} catch {}
		return chunks;
	}
	function getRpcResult(text, rpcId = GEMINI_READ_CONVERSATION_RPC) {
		for (const chunk of getResponseChunks(text)) {
			if (!Array.isArray(chunk)) continue;
			for (const entry of chunk) {
				if (!Array.isArray(entry) || entry[0] !== "wrb.fr" || entry[1] !== rpcId) continue;
				if (typeof entry[2] === "string") try {
					return JSON.parse(entry[2]);
				} catch {
					throw new Error(UNEXPECTED_FORMAT_ERROR);
				}
				const errorCode = at(entry, 5, 0);
				if (errorCode === 5) throw new Error("Gemini could not find this conversation.");
				if (errorCode === 7) throw new Error("Gemini denied access to this conversation.");
				throw new Error(UNEXPECTED_FORMAT_ERROR);
			}
		}
		throw new Error(UNEXPECTED_FORMAT_ERROR);
	}
	function parseGeminiTurnsPage(text) {
		const result = getRpcResult(text);
		if (!Array.isArray(result)) throw new Error(UNEXPECTED_FORMAT_ERROR);
		const cursor = result[1];
		return {
			turns: Array.isArray(result[0]) ? result[0] : [],
			nextCursor: typeof cursor === "string" && cursor ? cursor : null
		};
	}
	const GEMINI_LIST_CONVERSATIONS_RPC = "MaZiqc";
	function buildGeminiListRequest(request) {
		return buildBatchRequest(GEMINI_LIST_CONVERSATIONS_RPC, request, [
			request.pageSize,
			request.cursor,
			[
				request.pinned ? 1 : 0,
				null,
				1
			]
		]);
	}
	function parseGeminiConversationList(text) {
		const result = getRpcResult(text, GEMINI_LIST_CONVERSATIONS_RPC);
		if (!Array.isArray(result)) throw new Error("Gemini returned an unexpected chat list format.");
		const conversations = [];
		for (const chat of Array.isArray(result[2]) ? result[2] : []) {
			const rawId = stringValue(at(chat, 0));
			if (!rawId) continue;
			const seconds = at(chat, 5, 0);
			const nanos = at(chat, 5, 1);
			conversations.push({
				id: rawId.replace(/^c_/, ""),
				title: stringValue(at(chat, 1))?.trim() ?? "",
				updatedAt: typeof seconds === "number" ? seconds * 1e3 + (typeof nanos === "number" ? nanos / 1e6 : 0) : null
			});
		}
		const cursor = result[1];
		return {
			conversations,
			nextCursor: typeof cursor === "string" && cursor ? cursor : null
		};
	}
	function isGeminiImageUrl(value) {
		if (typeof value !== "string") return false;
		try {
			const url = new URL(value);
			const hostname = url.hostname.toLowerCase();
			return url.protocol === "https:" && !url.username && !url.password && !url.port && /^lh\d+\.(?:googleusercontent|google)\.com$/.test(hostname);
		} catch {
			return false;
		}
	}
	function isImageDescriptor(node) {
		return Array.isArray(node) && node[1] === 1 && isGeminiImageUrl(node[3]);
	}
	function isPngDescriptor(descriptor) {
		return descriptor[11] === "image/png" || /\.png$/i.test(stringValue(descriptor[2]) ?? "");
	}
	function getSparseField(container, field) {
		if (!Array.isArray(container)) return;
		const value = container[field];
		if (value !== null && value !== void 0 && !isRecord(value) && !(Array.isArray(value) && value.length === 0)) return value;
		const bundle = container[container.length - 1];
		return isRecord(bundle) ? bundle[String(field + 1)] : void 0;
	}
	const GENERATED_IMAGES_FIELD = 7;
	function getGeneratedImages(candidate) {
		const images = [];
		const seenUrls = /* @__PURE__ */ new Set();
		const visit = (node, depth) => {
			if (depth > 12) return;
			if (isRecord(node)) {
				for (const value of Object.values(node)) visit(value, depth + 1);
				return;
			}
			if (!Array.isArray(node)) return;
			const formats = node.filter(isImageDescriptor);
			const picked = formats.find(isPngDescriptor) ?? formats[0];
			if (picked && !seenUrls.has(picked[3])) {
				seenUrls.add(picked[3]);
				images.push({
					url: picked[3],
					fileName: stringValue(picked[2])?.trim() || "image"
				});
			}
			for (const child of node) if (!isImageDescriptor(child)) visit(child, depth + 1);
		};
		visit(getSparseField(candidate[12], GENERATED_IMAGES_FIELD), 0);
		return images;
	}
	function getAttachments(message) {
		const wrapper = message[4];
		if (!Array.isArray(wrapper)) return [];
		const primary = at(wrapper, 0, 3);
		return (Array.isArray(primary) ? primary : Array.isArray(wrapper[1]) ? wrapper[1] : []).filter((file) => Array.isArray(file) && typeof file[2] === "string");
	}
	function getAttachmentUrl(file) {
		return [
			file[3],
			at(file, 7, 1),
			at(file, 7, 0)
		].map(stringValue).find(Boolean);
	}
	function trimText(text) {
		return text.replace(/^(?:[ \t]*\n)+/, "").trimEnd();
	}
	function getPromptParts(prompt, seenMedia) {
		const message = at(prompt, 0);
		if (!Array.isArray(message)) return [];
		const parts = [];
		for (const file of getAttachments(message)) {
			const url = getAttachmentUrl(file);
			if (url) {
				if (seenMedia.has(url)) continue;
				seenMedia.add(url);
			}
			const fileName = stringValue(file[2])?.trim() || "file";
			const mimeType = stringValue(file[11]) ?? "";
			if (file[1] === 1 || mimeType.startsWith("image/")) {
				const [imageUrl = null, ...alternates] = [...new Set([
					file[3],
					at(file, 7, 1),
					at(file, 7, 0)
				].filter(isGeminiImageUrl))];
				parts.push({
					kind: "image",
					image: {
						url: imageUrl,
						...alternates.length > 0 ? { alternates } : {},
						fileName
					}
				});
			} else parts.push({
				kind: "text",
				text: `[Attachment: ${fileName}]`
			});
		}
		const text = trimText(stringValue(message[0]) ?? "");
		if (text) parts.push({
			kind: "text",
			text
		});
		return parts;
	}
	const MODEL_LABEL_RE = /^(?:Gemini\s+)?\d+(?:\.\d+)?\s+[A-Za-z][A-Za-z0-9 .-]{0,40}$/;
	function getReplyModel(reply) {
		const label = stringValue(at(reply, 21))?.trim() ?? "";
		if (!MODEL_LABEL_RE.test(label)) return;
		return modelName(label.startsWith("Gemini") ? label : `Gemini ${label}`);
	}
	function getShownCandidate(reply) {
		const candidates = at(reply, 0);
		if (!Array.isArray(candidates)) return null;
		const drafts = candidates.filter((candidate) => Array.isArray(candidate));
		const shownId = stringValue(at(reply, 3));
		return shownId && drafts.find((candidate) => candidate[0] === shownId) || drafts[0] || null;
	}
	const GEMINI_MARKUP_PATTERN = /\[cite_start\]|[ \t]*\[cite:\s*\d+(?:\s*,\s*\d+)*\s*\]|<(?:FollowUp|Image)\b(?:\s+[\w:-]+(?:="[^"]*")?)*\s*\/>|https?:\/\/googleusercontent\.com\/(?:[\w-]+\/)*[\w-]+/g;
	const DOCUMENT_LINK_PATTERN = /\/immersive_entry_chip\//;
	const CARD_CONTENT_PATTERN = /^https?:\/\/googleusercontent\.com\/card_content\/\d+/;
	function getFenceOpening(line) {
		return line.match(/^ {0,3}(`{3,}|~{3,})/)?.[1] ?? null;
	}
	function closesFence(line, fence) {
		const closing = line.match(/^ {0,3}(`{3,}|~{3,})[ \t]*$/)?.[1];
		return closing !== void 0 && closing[0] === fence[0] && closing.length >= fence.length;
	}
	function removeGeminiMarkup(text, documents = [], cite) {
		const remaining = [...documents];
		const lines = [];
		let fence = null;
		let skipBlankLine = false;
		for (const line of text.split("\n")) {
			if (fence !== null) {
				lines.push(line);
				if (closesFence(line, fence)) fence = null;
				continue;
			}
			if (skipBlankLine && !line.trim()) {
				skipBlankLine = false;
				continue;
			}
			skipBlankLine = false;
			fence = getFenceOpening(line);
			if (fence !== null) {
				lines.push(line);
				continue;
			}
			const inserted = [];
			const cleaned = line.replace(GEMINI_MARKUP_PATTERN, (match) => {
				const citation = match.match(/\[cite:\s*([\d,\s]+)\]/);
				if (citation) return cite ? cite((citation[1].match(/\d+/g) ?? []).map(Number)) : "";
				const document = DOCUMENT_LINK_PATTERN.test(match) ? remaining.shift() : void 0;
				if (document) inserted.push(document);
				return "";
			});
			if (cleaned === line) {
				lines.push(line);
				continue;
			}
			if (cleaned.trim()) lines.push(cleaned.trimEnd());
			else if (inserted.length === 0) skipBlankLine = lines.length > 0 && !lines[lines.length - 1].trim();
			for (const document of inserted) {
				if (lines.length > 0 && lines[lines.length - 1].trim()) lines.push("");
				lines.push(document, "");
				skipBlankLine = true;
			}
		}
		return [lines.join("\n"), ...remaining].map(trimText).filter(Boolean).join("\n\n");
	}
	const CITATIONS_FIELD = 43;
	function getCitedPages(container) {
		const pages = /* @__PURE__ */ new Map();
		const groups = getSparseField(container, CITATIONS_FIELD);
		if (!Array.isArray(groups)) return pages;
		for (const group of groups) {
			const marker = stringValue(at(group, 0, 0));
			const entries = at(group, 1);
			if (!marker || !Array.isArray(entries)) continue;
			((marker.match(/\[cite:\s*([\d,\s]+)\]/)?.[1] ?? marker).match(/\d+/g) ?? []).forEach((number, index) => {
				const url = stringValue(at(entries[index], 3, 0, 1));
				const id = Number(number);
				if (url && !pages.has(id)) pages.set(id, {
					url,
					title: stringValue(at(entries[index], 3, 0, 2)) ?? ""
				});
			});
		}
		return pages;
	}
	function citeWith(pages, sources) {
		return (numbers) => sources.note(numbers.map((number) => {
			const page = pages.get(number);
			return page ? sources.add(page.url, page.title) : null;
		}));
	}
	function getDocuments(candidate, sources) {
		const items = candidate[30];
		if (!Array.isArray(items)) return [];
		return items.flatMap((item) => {
			const pages = getCitedPages(at(item, 17, 1));
			const body = removeGeminiMarkup(stringValue(at(item, 4)) ?? "", [], citeWith(pages.size > 0 ? pages : getCitedPages(at(item, 5)), sources));
			if (!body) return [];
			const title = stringValue(at(item, 2))?.trim();
			return [title && !/^#{1,6}\s/.test(body) ? `**${title}**\n\n${body}` : body];
		});
	}
	function getReplyParts(candidate, seenMedia, sources) {
		let text = stringValue(at(candidate, 1, 0)) ?? "";
		if (CARD_CONTENT_PATTERN.test(text)) text = stringValue(at(candidate, 22, 0)) ?? text;
		const body = removeGeminiMarkup(text, getDocuments(candidate, sources), citeWith(getCitedPages(candidate[12]), sources));
		const parts = body ? [{
			kind: "text",
			text: body
		}] : [];
		for (const image of getGeneratedImages(candidate)) {
			if (image.url && seenMedia.has(image.url)) continue;
			if (image.url) seenMedia.add(image.url);
			parts.push({
				kind: "image",
				image
			});
		}
		return parts;
	}
	function convertGeminiTurns(turns) {
		const seenTurnIds = /* @__PURE__ */ new Set();
		const seenMedia = /* @__PURE__ */ new Set();
		const messages = [];
		for (const [index, turn] of [...turns].reverse().entries()) {
			if (!Array.isArray(turn)) continue;
			const turnId = stringValue(at(turn, 0, 1)) || `turn-${index + 1}`;
			if (seenTurnIds.has(turnId)) continue;
			seenTurnIds.add(turnId);
			const metadata = messageMetadata(timeFromSecondsAndNanos(turn[4]));
			const promptParts = getPromptParts(turn[2], seenMedia);
			if (promptParts.length > 0) messages.push({
				id: turnId,
				role: "user",
				parts: promptParts,
				...metadata
			});
			const candidate = getShownCandidate(turn[3]);
			const sources = new ReplySources();
			const replyParts = candidate ? getReplyParts(candidate, seenMedia, sources) : [];
			if (candidate && replyParts.length > 0) messages.push({
				id: stringValue(candidate[0]) || `${turnId}-reply`,
				role: "assistant",
				parts: replyParts,
				...replyExtras(stringValue(at(candidate, 37, 0, 0)) ?? "", sources),
				...messageMetadata(metadata.time, getReplyModel(turn[3]))
			});
		}
		return messages;
	}
	const NOTE_RE = new RegExp(`([0-9,]{0,200})`, "g");
	const STRAY_NOTE_CHAR_RE = new RegExp(`[]`, "g");
	const NOTE_OR_STRAY_RE = new RegExp(`([0-9,]{0,200})|[]`, "g");
	function noteNumbers(payload, count) {
		const numbers = [];
		for (const part of payload.split(",")) {
			const number = Number(part);
			if (Number.isInteger(number) && number >= 1 && number <= count && !numbers.includes(number)) numbers.push(number);
		}
		return numbers;
	}
	function replaceNotes(content, count, render) {
		return content.replace(NOTE_OR_STRAY_RE, (_match, payload) => {
			if (payload === void 0) return "";
			const numbers = noteNumbers(payload, count);
			return numbers.length > 0 ? render(numbers) : "";
		});
	}
	function stripNotes(content) {
		return content.replace(NOTE_RE, "").replace(STRAY_NOTE_CHAR_RE, "");
	}
	function sourceHost(url) {
		try {
			return new URL(url).hostname.replace(/^www\./, "");
		} catch {
			return "";
		}
	}
	function sourceLabel(source) {
		return source.title.trim() || sourceHost(source.url) || source.url || "Source";
	}
	function isSafeSourceUrl(url) {
		return /^https?:\/\/\S+$/i.test(url);
	}
	function escapeMarkdownLabel(text) {
		return text.replace(/\\/g, "\\\\").replace(/([[\]*_`])/g, "\\$1");
	}
	function markdownUrl(url) {
		return url.replace(/ /g, "%20").replace(/</g, "%3C").replace(/>/g, "%3E");
	}
	function markdownSourceLink(source) {
		const label = escapeMarkdownLabel(sourceLabel(source));
		return isSafeSourceUrl(source.url) ? `[${label}](${markdownUrl(source.url)})` : label;
	}
	function markdownFootnotes(content, sources, offset) {
		return replaceNotes(content, sources.length, (numbers) => numbers.map((number) => `[^${offset + number}]`).join(""));
	}
	function markdownFootnoteDefinitions(sources, offset) {
		return sources.map((source, index) => `[^${offset + index + 1}]: ${markdownSourceLink(source)}`).join("\n");
	}
	//#endregion
	//#region ../Gemini-Batch-Exporter-src/batch-entry.ts
	const BATCH_CONTENT_VERSION = 3;
	const MAX_GEMINI_PAGES = 1e3;
	const MAX_LIST_PAGES = 1e3;
	function readTokensFromPage() {
		for (const script of Array.from(document.scripts)) {
			const text = script.src ? "" : script.textContent ?? "";
			if (text.includes("SNlM0e")) {
				const tokens = readGeminiPageTokens(text);
				if (tokens) return tokens;
			}
		}
		return null;
	}
	async function fetchFreshTokens(accountPrefix) {
		const response = await fetch(new URL(`${accountPrefix}/app`, window.location.origin), {
			method: "GET",
			credentials: "include",
			headers: { Accept: "text/html" }
		});
		if (!response.ok) throw new Error(`Gemini 请求失败：${response.status}`);
		const tokens = readGeminiPageTokens(await response.text());
		if (!tokens) throw new Error("未登录 Gemini，请先在浏览器里登录 gemini.google.com。");
		return tokens;
	}
	let cachedTokens = null;
	async function getTokens(accountPrefix, forceFresh = false) {
		if (!forceFresh && cachedTokens && cachedTokens.prefix === accountPrefix) return cachedTokens.tokens;
		let tokens = null;
		if (!forceFresh && accountPrefix === getGeminiAccountPrefix(window.location.pathname)) tokens = readTokensFromPage();
		if (!tokens) tokens = await fetchFreshTokens(accountPrefix);
		cachedTokens = {
			prefix: accountPrefix,
			tokens
		};
		return tokens;
	}
	async function refreshTokens(accountPrefix) {
		cachedTokens = null;
		return getTokens(accountPrefix, true);
	}
	let requestId = 1e4 + Math.floor(Math.random() * 9e4);
	function postBatch(request) {
		return fetch(new URL(request.path, window.location.origin), {
			method: "POST",
			credentials: "include",
			headers: {
				"Content-Type": "application/x-www-form-urlencoded;charset=UTF-8",
				"X-Same-Domain": "1"
			},
			body: request.body
		});
	}
	const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
	async function listAllConversations() {
		const accountPrefix = getGeminiAccountPrefix(window.location.pathname);
		const found = /* @__PURE__ */ new Map();
		for (const pinned of [true, false]) {
			let cursor = null;
			for (let page = 0; page < MAX_LIST_PAGES; page += 1) {
				let tokens = await getTokens(accountPrefix);
				const fetchPage = (t) => {
					const request = buildGeminiListRequest({
						tokens: t,
						accountPrefix,
						sourcePath: `${accountPrefix}/app`,
						requestId,
						pinned,
						pageSize: 50,
						cursor
					});
					requestId += 1e5;
					return postBatch(request);
				};
				let response = await fetchPage(tokens);
				if (response.status === 400 || response.status === 401) {
					tokens = await refreshTokens(accountPrefix);
					response = await fetchPage(tokens);
				}
				if (response.status === 429) throw new Error("429 Gemini 限流，稍后再试。");
				if (!response.ok) throw new Error(`Gemini 列表请求失败：${response.status}`);
				const result = parseGeminiConversationList(await response.text());
				for (const conversation of result.conversations) if (!found.has(conversation.id)) found.set(conversation.id, {
					id: conversation.id,
					title: conversation.title || "",
					updatedAt: conversation.updatedAt
				});
				if (!result.nextCursor || result.nextCursor === cursor) break;
				cursor = result.nextCursor;
				await sleep(120);
			}
		}
		return Array.from(found.values());
	}
	async function readConversation(conversationId) {
		const accountPrefix = getGeminiAccountPrefix(window.location.pathname);
		const sourcePath = `${accountPrefix}/app/${conversationId}`;
		const turns = [];
		const seenCursors = /* @__PURE__ */ new Set();
		let cursor = null;
		for (let pageNumber = 1;; pageNumber += 1) {
			let tokens = await getTokens(accountPrefix);
			const fetchPage = (t) => {
				const request = buildGeminiReadRequest({
					conversationId,
					cursor,
					tokens: t,
					accountPrefix,
					sourcePath,
					requestId
				});
				requestId += 1e5;
				return postBatch(request);
			};
			let response = await fetchPage(tokens);
			if (response.status === 400 || response.status === 401) {
				tokens = await refreshTokens(accountPrefix);
				response = await fetchPage(tokens);
			}
			if (response.status === 429) throw new Error("429 Gemini 限流");
			if (!response.ok) throw new Error(`Gemini 请求失败：${response.status}`);
			const page = parseGeminiTurnsPage(await response.text());
			turns.push(...page.turns);
			if (!page.nextCursor || page.turns.length === 0) break;
			if (seenCursors.has(page.nextCursor)) throw new Error("Gemini 返回了重复的翻页游标，已中止以防死循环。");
			if (pageNumber >= MAX_GEMINI_PAGES) throw new Error("对话太长，超过分页上限。");
			seenCursors.add(page.nextCursor);
			cursor = page.nextCursor;
			await sleep(120);
		}
		return convertGeminiTurns(turns);
	}
	function escapeAlt(text) {
		return text.replace(/[[\]\\]/g, " ").replace(/\s+/g, " ").trim() || "图片";
	}
	function renderMarkdown(title, url, messages) {
		const lines = [
			`# ${title || "未命名对话"}`,
			"",
			`- 导出时间：${(/* @__PURE__ */ new Date()).toISOString()}`,
			`- 会话链接：${url}`,
			`- 消息数量：${messages.length}`,
			""
		];
		const images = [];
		let noteOffset = 0;
		for (const message of messages) {
			const isReply = message.role === "assistant";
			const label = isReply ? "Gemini" : "用户";
			const textParts = [];
			const imageParts = [];
			for (const part of message.parts) if (part.kind === "text") {
				const t = part.text.trim();
				if (t) textParts.push(t);
			} else {
				const index = images.length;
				const placeholder = `{{GEMINI_IMAGE_${index}}}`;
				const image = part.image;
				images.push({
					placeholder,
					url: image.url ?? "",
					alternates: image.alternates ?? [],
					fileName: image.fileName || `image-${index + 1}`
				});
				imageParts.push(`![${escapeAlt(image.fileName || "图片")}](${placeholder})`);
			}
			let text = textParts.join("\n\n").trim();
			const sources = message.sources ?? [];
			let footnoteBlock = "";
			if (isReply && sources.length > 0) {
				text = markdownFootnotes(text, sources, noteOffset);
				footnoteBlock = markdownFootnoteDefinitions(sources, noteOffset);
				noteOffset += sources.length;
			} else text = stripNotes(text);
			const blocks = [];
			const thinking = message.thinking?.trim();
			if (thinking) blocks.push(`<details>\n<summary>思考过程</summary>\n\n${stripNotes(thinking)}\n\n</details>`);
			if (text) blocks.push(text);
			if (imageParts.length) blocks.push(imageParts.join("\n\n"));
			if (footnoteBlock) blocks.push(footnoteBlock);
			lines.push(`## ${label}`, "", blocks.join("\n\n").trim(), "");
		}
		return {
			markdown: lines.join("\n"),
			images,
			messageCount: messages.length
		};
	}
	function parseGeminiAccountIdentity(source) {
		if (!source) return { email: "", gaiaId: "" };
		let email = "";
		let gaiaId = "";
		const em = source.match(/"oPEP7c":\s*"([^"@\\]+@[^"\\]+)"/);
		if (em) email = em[1];
		for (const key of ["S06Grb", "W3Yyqf", "qDCSke"]) {
			const m = source.match(new RegExp(`"${key}":\\s*"(\\d{5,})"`));
			if (m) { gaiaId = m[1]; break; }
		}
		if (!email) {
			const m2 = source.match(/"oPEP7c":\s*"([^"\\]+)"/);
			if (m2 && m2[1].includes("@")) email = m2[1];
		}
		return { email, gaiaId };
	}
	function readAccountFromPage() {
		for (const script of Array.from(document.scripts)) {
			if (script.src) continue;
			const text = script.textContent ?? "";
			if (!text.includes("oPEP7c") && !text.includes("S06Grb")) continue;
			const ident = parseGeminiAccountIdentity(text);
			if (ident.email || ident.gaiaId) return ident;
		}
		return { email: "", gaiaId: "" };
	}
	async function resolveGeminiAccountIdentity(accountPrefix) {
		const fromPage = readAccountFromPage();
		if (fromPage.email || fromPage.gaiaId) return fromPage;
		try {
			const res = await fetch(new URL(`${accountPrefix}/app`, window.location.origin), {
				method: "GET",
				credentials: "include",
				headers: { Accept: "text/html" }
			});
			if (res.ok) return parseGeminiAccountIdentity(await res.text());
		} catch {}
		return { email: "", gaiaId: "" };
	}
	chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
		if (!message || typeof message !== "object") return void 0;
		if (message.type === "GEMINI_BATCH_PING") {
			sendResponse({
				ok: true,
				version: BATCH_CONTENT_VERSION,
				href: location.href
			});
			return;
		}
		if (message.type === "GEMINI_ACCOUNT_ID") {
			const accountPrefix = getGeminiAccountPrefix(window.location.pathname);
			resolveGeminiAccountIdentity(accountPrefix).then((ident) => sendResponse({
				ok: true,
				data: {
					email: ident.email,
					gaiaId: ident.gaiaId,
					prefix: accountPrefix,
					href: location.href
				}
			})).catch((error) => sendResponse({
				ok: false,
				error: error?.message || String(error)
			}));
			return true;
		}
		if (message.type === "GEMINI_BATCH_LIST") {
			listAllConversations().then((list) => sendResponse({
				ok: true,
				data: list
			})).catch((error) => sendResponse({
				ok: false,
				error: error?.message || String(error)
			}));
			return true;
		}
		if (message.type === "GEMINI_BATCH_FETCH_IMAGE") {
			const url = typeof message.url === "string" ? message.url : "";
			(async () => {
				let last = "";
				for (const creds of ["include", "omit"]) try {
					const res = await fetch(url, {
						method: "GET",
						credentials: creds
					});
					if (!res.ok) {
						last = `HTTP ${res.status}`;
						continue;
					}
					const buf = await res.arrayBuffer();
					const ct = res.headers.get("content-type") || "";
					if (!/^image\//i.test(ct) || !buf.byteLength) {
						last = `not image: ${ct}`;
						continue;
					}
					const bytes = new Uint8Array(buf);
					let binary = "";
					const chunk = 32768;
					for (let i = 0; i < bytes.length; i += chunk) binary += String.fromCharCode.apply(null, Array.from(bytes.subarray(i, i + chunk)));
					return {
						ok: true,
						status: res.status,
						contentType: ct,
						size: buf.byteLength,
						base64: btoa(binary)
					};
				} catch (error) {
					last = String(error?.message || error);
				}
				return {
					ok: false,
					error: last || "failed"
				};
			})().then((data) => sendResponse(data)).catch((error) => sendResponse({
				ok: false,
				error: error?.message || String(error)
			}));
			return true;
		}
		if (message.type === "GEMINI_BATCH_FETCH") {
			const id = typeof message.id === "string" ? message.id : "";
			const title = typeof message.title === "string" ? message.title : "";
			if (!/^[A-Za-z0-9_-]{1,128}$/.test(id)) {
				sendResponse({
					ok: false,
					error: "无效的会话 ID"
				});
				return;
			}
			(async () => {
				const messages = await readConversation(id);
				const accountPrefix = getGeminiAccountPrefix(window.location.pathname);
				const url = `${window.location.origin}${accountPrefix}/app/${id}`;
				const rendered = renderMarkdown(title, url, messages);
				return {
					id,
					title,
					url,
					...rendered
				};
			})().then((data) => sendResponse({
				ok: true,
				data
			})).catch((error) => sendResponse({
				ok: false,
				error: error?.message || String(error)
			}));
			return true;
		}
	});
	//#endregion
})();
