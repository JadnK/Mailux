import type { DragEvent, FormEvent } from "react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { RichTextEditor } from "./RichTextEditor";
import { AdminPanel } from "./AdminPanel";
import { SettingsPanel } from "./SettingsPanel";
import {
  createFolder,
  deleteMail,
  downloadAttachment,
  getMailbox,
  getMySettings,
  getMyTemplates,
  getSenders,
  listFolders,
  markAsRead,
  markAsUnread,
  moveMail,
  sendMail,
  setFlagged,
} from "../api/mailClient";
import type {
  ComposePayload,
  FolderItem,
  Mail,
  MailFolder,
  MailTemplate,
  Session,
  UserSettings,
} from "../types/mail";
import { htmlToText, textToHtml } from "../utils/richText";
import { initialsOf } from "../utils/text";

const SYSTEM_FOLDERS: FolderItem[] = [
  { id: "INBOX", label: "Posteingang", mailbox: "INBOX", system: true },
  { id: "Sent", label: "Gesendet", mailbox: "Sent", system: true },
  { id: "Drafts", label: "Entwürfe", mailbox: "Drafts", system: true },
  { id: "Archive", label: "Archiv", mailbox: "Archive", system: true },
  { id: "Spam", label: "Spam", mailbox: "Spam", system: true },
  { id: "Trash", label: "Papierkorb", mailbox: "Trash", system: true, destructive: true },
];

const STANDARD_MAILBOX_NAMES = new Set(SYSTEM_FOLDERS.map((folder) => folder.mailbox));

const FOLDER_ICONS: Record<string, string> = {
  INBOX:
    "M4 4h16v10.5l-2.2 3.7a2 2 0 0 1-1.72.98H7.92a2 2 0 0 1-1.72-.98L4 14.5V4Zm0 10.5 3 3h10l3-3M4 10h4l1.5 2h5L16 10h4",
  Sent: "M3 11.5 20.5 4 13 20.5l-2.6-6.9L3 11.5Zm0 0 8-1.4",
  Drafts: "M12 20h9M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z",
  Archive: "M4 7h16v13H4zM4 4h16v3H4zM10 11h4",
  Spam: "M12 3 3 21h18ZM12 9v5m0 3h.01",
  Trash: "M4 7h16M9 7V4h6v3m-8 0 1 13h8l1-13",
};

function folderIcon(mailbox: string): string {
  return FOLDER_ICONS[mailbox] ?? "M4 7h16v13H4zM4 7l8-4 8 4";
}

type MailShellProps = {
  session: Session;
  onLogout: () => void;
};

function formatListDate(value: string): string {
  if (!value) return "";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;

  const now = new Date();
  const sameDay = date.toDateString() === now.toDateString();

  if (sameDay) {
    return new Intl.DateTimeFormat("de-DE", { hour: "2-digit", minute: "2-digit" }).format(date);
  }

  const sameYear = date.getFullYear() === now.getFullYear();
  return new Intl.DateTimeFormat("de-DE", {
    day: "2-digit",
    month: "short",
    year: sameYear ? undefined : "numeric",
  }).format(date);
}

function formatFullDate(value: string): string {
  if (!value) return "";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;

  return new Intl.DateTimeFormat("de-DE", {
    day: "2-digit",
    month: "long",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  }).format(date);
}

function formatBytes(bytes: number): string {
  if (!bytes) return "0 B";
  const units = ["B", "KB", "MB", "GB"];
  const exponent = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), units.length - 1);
  const value = bytes / 1024 ** exponent;
  return `${exponent === 0 ? value : value.toFixed(1)} ${units[exponent]}`;
}

type Address = { name: string; email: string };

function parseAddress(raw: string): Address {
  if (!raw) return { name: "Unbekannt", email: "" };

  const match = raw.match(/^"?([^"<]*)"?\s*<([^>]+)>\s*$/);
  if (match) {
    const name = match[1].trim();
    const email = match[2].trim();
    return { name: name || email, email };
  }

  return { name: raw.trim(), email: raw.trim() };
}

function getSenderAddress(mail: Mail, folder: string): Address {
  if (folder === "Sent") return parseAddress(mail.to || "Unbekannter Empfänger");
  return parseAddress(mail.from || "Unbekannter Absender");
}

function plainPreview(mail?: Mail): string {
  if (!mail) return "";
  const text = mail.text || mail.html?.replace(/<[^>]+>/g, " ") || "";
  return text.replace(/\s+/g, " ").trim();
}

/** Protocols a link inside a received mail may open (always in a new tab). */
const SAFE_LINK_PROTOCOLS = new Set(["http:", "https:", "mailto:", "tel:"]);

/**
 * Makes every link in the mail iframe open in a new tab instead of
 * navigating the iframe itself (which would replace the mail with the
 * linked page). In-mail anchors (`#section`) just scroll; anything that
 * isn't http(s)/mailto/tel (e.g. `javascript:`) is swallowed.
 */
function handleMailLinkClick(event: MouseEvent) {
  const target = event.target as Element | null;
  const anchor = target?.closest?.("a[href], area[href]") as HTMLAnchorElement | null;
  if (!anchor) return;

  const rawHref = anchor.getAttribute("href")?.trim() ?? "";
  event.preventDefault();

  if (rawHref.startsWith("#")) {
    const id = decodeURIComponent(rawHref.slice(1));
    if (!id) return;
    const doc = anchor.ownerDocument;
    const dest = doc.getElementById(id) ?? doc.getElementsByName(id)[0];
    dest?.scrollIntoView({ behavior: "smooth", block: "start" });
    return;
  }

  let url: URL;
  try {
    url = new URL(anchor.href);
  } catch {
    return;
  }
  if (!SAFE_LINK_PROTOCOLS.has(url.protocol)) return;

  window.open(url.toString(), "_blank", "noopener,noreferrer");
}

function wrapMailHtml(html: string): string {
  // <base target> as a fallback so anything we don't intercept (form
  // submits) also opens outside the iframe, and no-referrer so opening a
  // link doesn't leak the webmail URL.
  const baseTags = `<base target="_blank"><meta name="referrer" content="no-referrer">`;
  const baseStyle = `${baseTags}<style>
    html, body { margin: 0; }
    body {
      padding: 24px;
      font-family: 'Inter', ui-sans-serif, system-ui, -apple-system, sans-serif;
      color: #1c2230;
      background: #ffffff;
      line-height: 1.55;
    }
    img { max-width: 100%; height: auto; }
    a { color: #2454ff; }
    table { max-width: 100%; }
    ::selection { background: rgba(37, 99, 235, 0.28); }
  </style>`;

  if (/<head[^>]*>/i.test(html)) {
    return html.replace(/<head[^>]*>/i, (match) => `${match}${baseStyle}`);
  }

  if (/<html[^>]*>/i.test(html)) {
    return html.replace(/<html[^>]*>/i, (match) => `${match}${baseStyle}`);
  }

  return `${baseStyle}${html}`;
}

const EMPTY_COMPOSE: ComposePayload = {
  from: "",
  to: "",
  cc: "",
  bcc: "",
  subject: "",
  text: "",
  html: "",
  attachments: [],
};

const ADDRESS_IN_HEADER_RE = /[^\s<>,;"']+@[^\s<>,;"']+/g;

/** All bare addresses in a header like `"A" <a@x.de>, b@y.de`, lowercased. */
function addressesIn(header: string | undefined): string[] {
  return (header?.match(ADDRESS_IN_HEADER_RE) ?? []).map((address) => address.toLowerCase());
}

function lastFromKey(username: string): string {
  return `mailux:last-from:${username}`;
}

function readLastFrom(username: string): string {
  try {
    return localStorage.getItem(lastFromKey(username)) ?? "";
  } catch {
    return "";
  }
}

function writeLastFrom(username: string, address: string) {
  try {
    localStorage.setItem(lastFromKey(username), address);
  } catch {
    // Storage unavailable (private mode etc.) - just don't remember it.
  }
}

/**
 * Renders a received message's HTML in a sandboxed iframe, sized to fit
 * its actual content instead of a fixed height - so long emails aren't
 * squeezed into a small "window within a window" with its own nested
 * scrollbar. `.message-body` (the ancestor) is the only scroll region.
 *
 * `allow-same-origin` (with no `allow-scripts`, `allow-forms`, etc.) is
 * what makes measuring the content possible at all: without it the iframe
 * gets an opaque cross-origin document and `contentDocument` throws. The
 * mail HTML still can't execute any script - it's just no longer treated
 * as cross-origin for the purpose of reading its rendered height.
 *
 * Links: clicks are intercepted (handleMailLinkClick) and opened in a new
 * tab, so the iframe itself never navigates away from the mail.
 * `allow-popups(-to-escape-sandbox)` lets those tabs (and form submits,
 * via `allow-forms` + `<base target="_blank">`) behave like normal pages.
 */
function MailIframe({ html }: { html: string }) {
  const iframeRef = useRef<HTMLIFrameElement | null>(null);

  useEffect(() => {
    const iframe = iframeRef.current;
    if (!iframe) return;

    let observer: ResizeObserver | undefined;
    let cancelled = false;

    function resize() {
      if (cancelled) return;
      const frame = iframeRef.current;
      if (!frame) return;

      try {
        const doc = frame.contentDocument;
        if (!doc) return;
        const height = Math.max(
          doc.documentElement?.scrollHeight ?? 0,
          doc.body?.scrollHeight ?? 0
        );
        if (height > 0) frame.style.height = `${height}px`;
      } catch {
        // Not reachable for some reason - the CSS min-height fallback
        // still applies, it's just no longer content-fitted.
      }
    }

    function handleLoad() {
      resize();

      try {
        const frame = iframeRef.current;
        const doc = frame?.contentDocument;
        if (!doc) return;

        doc.addEventListener("click", handleMailLinkClick);

        // Images (and webfonts) can keep loading after the iframe's own
        // load event fires, silently growing the content after we already
        // measured it once - catch those too.
        Array.from(doc.images).forEach((img) => {
          if (!img.complete) img.addEventListener("load", resize, { once: true });
        });

        if ("ResizeObserver" in window) {
          observer = new ResizeObserver(resize);
          observer.observe(doc.documentElement);
        }
      } catch {
        // Cross-origin or otherwise unreachable.
      }
    }

    iframe.addEventListener("load", handleLoad);
    return () => {
      cancelled = true;
      iframe.removeEventListener("load", handleLoad);
      observer?.disconnect();
    };
  }, [html]);

  return (
    <iframe
      ref={iframeRef}
      title="Nachricht"
      sandbox="allow-same-origin allow-popups allow-popups-to-escape-sandbox allow-forms"
      srcDoc={wrapMailHtml(html)}
    />
  );
}

type ContextMenuState = {
  x: number;
  y: number;
  mail: Mail;
};

export function MailShell({ session, onLogout }: MailShellProps) {
  const [activeFolder, setActiveFolder] = useState<FolderItem>(SYSTEM_FOLDERS[0]);
  // A sudo-only admin with no mailbox of their own has nothing to read in
  // "mail" - land them on Verwaltung (if they're admin) or Einstellungen
  // instead, and never on the empty inbox view.
  const [activeView, setActiveView] = useState<"mail" | "settings" | "admin">(
    session.hasMailbox ? "mail" : session.isAdmin ? "admin" : "settings"
  );
  const [mySettings, setMySettings] = useState<UserSettings | null>(null);
  const [mails, setMails] = useState<Mail[]>([]);
  const [folderExists, setFolderExists] = useState(true);
  const [selectedUid, setSelectedUid] = useState<number | string | null>(null);
  const [query, setQuery] = useState("");
  const [unreadOnly, setUnreadOnly] = useState(false);
  const [isLoading, setIsLoading] = useState(false);
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");
  const [composeOpen, setComposeOpen] = useState(false);
  const [replyOpen, setReplyOpen] = useState(false);
  const [showCcBcc, setShowCcBcc] = useState(false);
  const [isDroppingFile, setIsDroppingFile] = useState(false);
  const [compose, setCompose] = useState<ComposePayload>(EMPTY_COMPOSE);
  const [isSending, setIsSending] = useState(false);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const searchInputRef = useRef<HTMLInputElement | null>(null);

  const [templates, setTemplates] = useState<MailTemplate[]>([]);
  const [senders, setSenders] = useState<string[]>([]);
  const [flaggedOnly, setFlaggedOnly] = useState(false);
  const [customFolders, setCustomFolders] = useState<MailFolder[]>([]);
  const [isCreatingFolder, setIsCreatingFolder] = useState(false);
  const [newFolderOpen, setNewFolderOpen] = useState(false);
  const [newFolderName, setNewFolderName] = useState("");
  const [folderError, setFolderError] = useState("");
  const [contextMenu, setContextMenu] = useState<ContextMenuState | null>(null);
  const [dragOverMailbox, setDragOverMailbox] = useState<string | null>(null);

  const displayName = mySettings?.name || session.username;
  const accountInitials = useMemo(() => initialsOf(displayName), [displayName]);
  const isTrash = activeFolder.mailbox === "Trash";
  const unreadCount = useMemo(() => mails.filter((mail) => !mail.seen).length, [mails]);

  // Custom (user-created) folders, as FolderItems so they render through
  // the exact same sidebar/list code path as the six standard ones -
  // filtering out anything that happens to share a name with a standard
  // mailbox (defensive; the backend already refuses to create one).
  const customFolderItems = useMemo<FolderItem[]>(
    () =>
      customFolders
        .filter((folder) => !STANDARD_MAILBOX_NAMES.has(folder.name))
        .map((folder) => ({ id: folder.name, label: folder.name, mailbox: folder.name })),
    [customFolders]
  );

  const allFolders = useMemo(
    () => [...SYSTEM_FOLDERS, ...customFolderItems],
    [customFolderItems]
  );

  const visibleMails = useMemo(() => {
    const value = query.trim().toLowerCase();
    return mails.filter((mail) => {
      if (unreadOnly && mail.seen) return false;
      if (flaggedOnly && !mail.flagged) return false;
      if (!value) return true;
      return [mail.from, mail.to, mail.subject, mail.text]
        .filter(Boolean)
        .join(" ")
        .toLowerCase()
        .includes(value);
    });
  }, [mails, query, unreadOnly, flaggedOnly]);

  const selectedMail =
    visibleMails.find((mail) => String(mail.uid) === String(selectedUid)) ?? visibleMails[0];

  // A fresh compose/reply session is seeded with two blank lines followed
  // by the user's signature, so it's visible and editable right there in
  // the body (not a separate, hidden field) - the cursor is placed above
  // it by RichTextEditor itself.
  // New mail: the address used last time (if still allowed), else the first one.
  const defaultFrom = useCallback((): string => {
    const last = readLastFrom(session.username);
    return senders.includes(last) ? last : senders[0] ?? "";
  }, [senders, session.username]);

  const draftHtml = useCallback((): string => {
    if (!mySettings?.signature) return "<br><br>";
    return `<br><br>${textToHtml(mySettings.signature)}`;
  }, [mySettings?.signature]);

  async function loadFolders() {
    try {
      const folders = await listFolders(session);
      setCustomFolders(folders);
    } catch {
      // Non-fatal - the sidebar just falls back to the six standard
      // folders until this can be retried (e.g. by creating a folder,
      // which refreshes the list itself).
    }
  }

  async function loadFolder(folder = activeFolder) {
    setIsLoading(true);
    setError("");
    setNotice("");

    try {
      const result = await getMailbox(session, folder.mailbox);
      setMails(result.mails);
      setFolderExists(result.folderExists);
      setSelectedUid(result.mails[0]?.uid ?? null);
    } catch (err) {
      setMails([]);
      setFolderExists(true);
      setSelectedUid(null);
      setError(err instanceof Error ? err.message : "Ordner konnte nicht geladen werden");
    } finally {
      setIsLoading(false);
    }
  }

  useEffect(() => {
    // getMySettings/getMyTemplates still make sense without a mailbox
    // (password change lives in Einstellungen too) - only the IMAP-backed
    // folder loading needs an actual mailbox to exist.
    if (session.hasMailbox) {
      loadFolder(SYSTEM_FOLDERS[0]);
      loadFolders();
    }
    getMySettings(session)
      .then(setMySettings)
      .catch(() => {
        // Non-fatal - the sidebar just falls back to the username/initials
        // until settings can be loaded (e.g. retried by opening Einstellungen).
      });
    if (session.hasMailbox) {
      getSenders(session)
        .then(setSenders)
        .catch(() => {
          // Non-fatal - without the list the server just uses the default address.
        });
      getMyTemplates(session)
        .then(setTemplates)
        .catch(() => {
          // Non-fatal - the compose toolbar just skips the "insert template"
          // dropdown until this can be retried.
        });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Closes the right-click context menu on any click elsewhere, or Escape -
  // the standard behavior for this kind of menu.
  useEffect(() => {
    if (!contextMenu) return;

    function handleClick() {
      setContextMenu(null);
    }
    function handleKeyDown(event: KeyboardEvent) {
      if (event.key === "Escape") setContextMenu(null);
    }

    window.addEventListener("click", handleClick);
    window.addEventListener("contextmenu", handleClick);
    window.addEventListener("keydown", handleKeyDown);
    return () => {
      window.removeEventListener("click", handleClick);
      window.removeEventListener("contextmenu", handleClick);
      window.removeEventListener("keydown", handleKeyDown);
    };
  }, [contextMenu]);

  // Compose modal: Escape closes it, and the page behind it stops
  // scrolling while it's open so it can never visually bleed into the
  // list/reader panels underneath.
  useEffect(() => {
    if (!composeOpen) return;

    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";

    function handleKeyDown(event: KeyboardEvent) {
      if (event.key === "Escape") {
        setComposeOpen(false);
      }
    }

    window.addEventListener("keydown", handleKeyDown);
    return () => {
      document.body.style.overflow = previousOverflow;
      window.removeEventListener("keydown", handleKeyDown);
    };
  }, [composeOpen]);

  // The inline reply box isn't a modal (nothing behind it needs to be
  // blocked), so it only needs its own Escape-to-dismiss, not the scroll
  // lock above.
  useEffect(() => {
    if (!replyOpen) return;

    function handleKeyDown(event: KeyboardEvent) {
      if (event.key === "Escape") {
        setReplyOpen(false);
      }
    }

    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [replyOpen]);

  // Global keyboard shortcuts: "c" starts a new message, "/" jumps to
  // search. Both are ignored while the user is already typing somewhere,
  // and while the compose modal has its own Escape handler above.
  useEffect(() => {
    function handleGlobalKeyDown(event: KeyboardEvent) {
      if (composeOpen) return;
      if (!session.hasMailbox) return;

      const target = event.target as HTMLElement | null;
      const isTyping =
        !!target &&
        (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.isContentEditable);
      if (isTyping) return;

      if (event.key === "c") {
        event.preventDefault();
        setCompose({ ...EMPTY_COMPOSE, from: defaultFrom(), html: draftHtml() });
        setShowCcBcc(false);
        setReplyOpen(false);
        setComposeOpen(true);
      } else if (event.key === "/") {
        event.preventDefault();
        searchInputRef.current?.focus();
      }
    }

    window.addEventListener("keydown", handleGlobalKeyDown);
    return () => window.removeEventListener("keydown", handleGlobalKeyDown);
  }, [composeOpen, defaultFrom, draftHtml, session.hasMailbox]);

  async function switchFolder(folder: FolderItem) {
    setActiveView("mail");
    setActiveFolder(folder);
    setReplyOpen(false);
    await loadFolder(folder);
  }

  function selectMail(mail: Mail) {
    setSelectedUid(mail.uid);
    setReplyOpen(false);

    if (!mail.seen) {
      setMails((prev) => prev.map((m) => (m.uid === mail.uid ? { ...m, seen: true } : m)));
      markAsRead(session, activeFolder.mailbox, mail.uid).catch(() => {
        // Non-fatal - worst case the message just shows as unread again
        // after the next reload.
      });
    }
  }

  async function handleDelete(mail: Mail | undefined) {
    if (!mail) return;

    if (isTrash) {
      const confirmed = window.confirm(
        `Mail "${mail.subject || "(ohne Betreff)"}" endgültig löschen? Das kann nicht rückgängig gemacht werden.`
      );
      if (!confirmed) return;
    }

    try {
      const result = await deleteMail(session, activeFolder.mailbox, mail.uid);
      setNotice(result.movedToTrash ? "In den Papierkorb verschoben." : "Endgültig gelöscht.");
      await loadFolder(activeFolder);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Löschen fehlgeschlagen");
    }
  }

  async function handleCreateFolder(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const name = newFolderName.trim();
    if (!name) return;

    setFolderError("");
    setIsCreatingFolder(true);

    try {
      await createFolder(session, name);
      await loadFolders();
      setNewFolderName("");
      setNewFolderOpen(false);
    } catch (err) {
      setFolderError(err instanceof Error ? err.message : "Ordner konnte nicht erstellt werden");
    } finally {
      setIsCreatingFolder(false);
    }
  }

  // Moves a mail into another folder - used by both the right-click
  // context menu and dragging a message row onto a sidebar folder.
  async function handleMoveMail(mail: Mail, targetMailbox: string) {
    if (targetMailbox === activeFolder.mailbox) return;

    setContextMenu(null);
    const previousMails = mails;
    setMails((prev) => prev.filter((m) => String(m.uid) !== String(mail.uid)));

    try {
      await moveMail(session, activeFolder.mailbox, mail.uid, targetMailbox);
      setNotice(`Nach "${targetMailbox}" verschoben.`);
      if (String(selectedUid) === String(mail.uid)) setSelectedUid(null);
    } catch (err) {
      setMails(previousMails);
      setError(err instanceof Error ? err.message : "Verschieben fehlgeschlagen");
    }
  }

  async function handleToggleRead(mail: Mail) {
    setContextMenu(null);
    const nextSeen = !mail.seen;
    setMails((prev) => prev.map((m) => (m.uid === mail.uid ? { ...m, seen: nextSeen } : m)));

    try {
      if (nextSeen) {
        await markAsRead(session, activeFolder.mailbox, mail.uid);
      } else {
        await markAsUnread(session, activeFolder.mailbox, mail.uid);
      }
    } catch {
      // Non-fatal - worst case it reverts to its previous state on the
      // next reload.
    }
  }

  async function handleToggleFlag(mail: Mail) {
    setContextMenu(null);
    const nextFlagged = !mail.flagged;
    setMails((prev) => prev.map((m) => (m.uid === mail.uid ? { ...m, flagged: nextFlagged } : m)));

    try {
      await setFlagged(session, activeFolder.mailbox, mail.uid, nextFlagged);
    } catch {
      // Non-fatal - worst case it reverts to its previous state on the
      // next reload.
    }
  }

  function addAttachments(files: FileList | File[]) {
    setCompose((prev) => ({
      ...prev,
      attachments: [...(prev.attachments ?? []), ...Array.from(files)],
    }));
  }

  function removeAttachment(index: number) {
    setCompose((prev) => ({
      ...prev,
      attachments: (prev.attachments ?? []).filter((_, i) => i !== index),
    }));
  }

  function handleComposeDrop(event: DragEvent<HTMLFormElement>) {
    event.preventDefault();
    setIsDroppingFile(false);
    if (event.dataTransfer.files.length > 0) {
      addAttachments(event.dataTransfer.files);
    }
  }

  async function handleSend(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setError("");
    setNotice("");

    const html = compose.html ?? "";
    const text = htmlToText(html);
    if (!text) {
      setError("Nachricht darf nicht leer sein");
      return;
    }

    setIsSending(true);

    try {
      await sendMail(session, { ...compose, text, html });
      if (compose.from && !replyOpen) writeLastFrom(session.username, compose.from);
      setCompose(EMPTY_COMPOSE);
      setShowCcBcc(false);
      setComposeOpen(false);
      setReplyOpen(false);
      setNotice("Nachricht wurde gesendet.");
      if (activeFolder.mailbox === "Sent") await loadFolder(activeFolder);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Senden fehlgeschlagen");
    } finally {
      setIsSending(false);
    }
  }

  // Gmail-style reply: an inline composer under the open message, not a
  // separate modal on top of it - so the message you're replying to stays
  // visible while you write, instead of being hidden and dumped as a
  // quoted text blob into the textarea.
  function openReply(mail: Mail) {
    // Reply from whichever of our addresses the mail was sent to, so an
    // answer to kontakt@other-domain.de doesn't go out as user@MAIL_DOMAIN.
    const receivedAt = addressesIn(mail.to).find((address) => senders.includes(address));

    setCompose({
      from: receivedAt ?? defaultFrom(),
      to: mail.from,
      cc: "",
      bcc: "",
      subject: mail.subject?.startsWith("Re:") ? mail.subject : `Re: ${mail.subject || ""}`,
      text: "",
      html: draftHtml(),
      attachments: [],
    });
    setShowCcBcc(false);
    setComposeOpen(false);
    setReplyOpen(true);
  }

  async function handleDownloadAttachment(mail: Mail, attachmentIndex: number, filename: string) {
    try {
      await downloadAttachment(session, activeFolder.mailbox, mail.uid, attachmentIndex, filename);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Anhang konnte nicht geladen werden");
    }
  }

  const selectedAddress = selectedMail ? parseAddress(selectedMail.from || "") : null;

  // Defensive fallback: an account that is neither an admin nor has a
  // mailbox has nothing this app can show it. Shouldn't normally happen
  // (every account Mailux manages is one or the other) but a pre-existing
  // system account with a valid PAM password and neither could log in.
  if (!session.hasMailbox && !session.isAdmin) {
    // Reuses the login screen's full-viewport centered layout (a single
    // <main> inside the mail-app grid would only fill its first column,
    // not the page) - and it visually ties this dead-end state back to
    // the login screen it most resembles.
    return (
      <div className="login-screen">
        <div className="login-card no-access-state">
          <h1>Kein Zugriff eingerichtet</h1>
          <p>
            Für <strong>{session.username}</strong> ist weder eine Mailbox noch ein
            Admin-Zugang (sudo) eingerichtet. Wende dich an eine Person mit Admin-Rechten.
          </p>
          <button className="ghost-button" onClick={onLogout}>
            Abmelden
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className={`mail-app ${activeView !== "mail" ? "mail-app--single" : ""}`}>
      <aside className="sidebar">
        <div className="sidebar-header">
          <div className="account-block">
            <div className="product-name">Mailux</div>
            <div className="account-line">
              <span className="account-avatar">{accountInitials}</span>
              <span>{displayName}</span>
            </div>
          </div>
          <button className="icon-button" onClick={onLogout} title="Abmelden" aria-label="Abmelden">
            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
              <path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4" />
              <path d="M16 17l5-5-5-5" />
              <path d="M21 12H9" />
            </svg>
          </button>
        </div>

        {session.hasMailbox && (
          <button
            className="compose-button"
            onClick={() => {
              setCompose({ ...EMPTY_COMPOSE, from: defaultFrom(), html: draftHtml() });
              setShowCcBcc(false);
              setReplyOpen(false);
              setComposeOpen(true);
            }}
            title="Neue Nachricht (c)"
          >
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
              <path d="M12 5v14M5 12h14" />
            </svg>
            Neue Nachricht
          </button>
        )}

        <button
          className={`secondary-nav-button ${activeView === "settings" ? "active" : ""}`}
          onClick={() => setActiveView("settings")}
        >
          <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
            <circle cx="12" cy="12" r="3" />
            <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z" />
          </svg>
          Einstellungen
        </button>

        {session.isAdmin && (
          <button
            className={`secondary-nav-button ${activeView === "admin" ? "active" : ""}`}
            onClick={() => setActiveView("admin")}
          >
            <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
              <path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2" />
              <circle cx="9" cy="7" r="4" />
              <path d="M22 21v-2a4 4 0 0 0-3-3.87M16 3.13a4 4 0 0 1 0 7.75" />
            </svg>
            Verwaltung
          </button>
        )}

        {session.hasMailbox && (
        <nav className="folder-list" aria-label="Mail folders">
          {allFolders.map((folder) => {
            const isActive = activeView === "mail" && activeFolder.mailbox === folder.mailbox;
            const badgeCount = folder.mailbox === "INBOX" && activeFolder.mailbox === "INBOX" ? unreadCount : 0;
            const isDropTarget = dragOverMailbox === folder.mailbox && folder.mailbox !== activeFolder.mailbox;
            return (
              <button
                key={folder.mailbox}
                className={`folder-button ${isActive ? "active" : ""} ${folder.destructive ? "danger-folder" : ""} ${isDropTarget ? "drop-target" : ""}`}
                onClick={() => switchFolder(folder)}
                onDragOver={(event) => {
                  if (folder.mailbox === activeFolder.mailbox) return;
                  event.preventDefault();
                  setDragOverMailbox(folder.mailbox);
                }}
                onDragLeave={() => setDragOverMailbox((prev) => (prev === folder.mailbox ? null : prev))}
                onDrop={(event) => {
                  event.preventDefault();
                  setDragOverMailbox(null);
                  const uid = event.dataTransfer.getData("text/mailux-uid");
                  const mail = mails.find((m) => String(m.uid) === uid);
                  if (mail) handleMoveMail(mail, folder.mailbox);
                }}
              >
                <span className="folder-label">
                  <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
                    <path d={folderIcon(folder.mailbox)} />
                  </svg>
                  {folder.label}
                </span>
                {badgeCount > 0 && <span className="folder-count">{badgeCount}</span>}
              </button>
            );
          })}

          {newFolderOpen ? (
            <form
              className="new-folder-form"
              onSubmit={handleCreateFolder}
              onBlur={(event) => {
                if (!event.currentTarget.contains(event.relatedTarget as Node) && !newFolderName.trim()) {
                  setNewFolderOpen(false);
                }
              }}
            >
              <input
                autoFocus
                value={newFolderName}
                onChange={(event) => setNewFolderName(event.target.value)}
                placeholder="Ordnername"
                aria-label="Neuer Ordnername"
                onKeyDown={(event) => {
                  if (event.key === "Escape") {
                    setNewFolderName("");
                    setNewFolderOpen(false);
                  }
                }}
              />
              <button type="submit" className="icon-button" disabled={isCreatingFolder} title="Erstellen" aria-label="Ordner erstellen">
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
                  <path d="M5 12l5 5L20 7" />
                </svg>
              </button>
            </form>
          ) : (
            <button
              className="folder-button new-folder-button"
              onClick={() => setNewFolderOpen(true)}
              type="button"
            >
              <span className="folder-label">
                <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
                  <path d="M12 5v14M5 12h14" />
                </svg>
                Neuer Ordner
              </span>
            </button>
          )}
          {folderError && <p className="folder-error">{folderError}</p>}
        </nav>
        )}
      </aside>

      {activeView === "mail" && (
        <section className="message-list-panel">
          <header className="panel-header">
            <div>
              <h2>{activeFolder.label}</h2>
              <p>
                {isLoading
                  ? "Lade Nachrichten…"
                  : folderExists
                    ? `${visibleMails.length} Nachrichten`
                    : "Ordner nicht vorhanden"}
              </p>
            </div>
            <div className="panel-header-actions">
              <button
                className={`ghost-button icon-only unread-filter-button ${unreadOnly ? "active" : ""}`}
                onClick={() => setUnreadOnly((prev) => !prev)}
                title={unreadOnly ? "Alle Nachrichten anzeigen" : "Nur ungelesene anzeigen"}
                aria-pressed={unreadOnly}
              >
                <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                  <circle cx="12" cy="12" r="4" />
                </svg>
              </button>
              <button
                className={`ghost-button icon-only star-filter-button ${flaggedOnly ? "active" : ""}`}
                onClick={() => setFlaggedOnly((prev) => !prev)}
                title={flaggedOnly ? "Alle Nachrichten anzeigen" : "Nur markierte anzeigen"}
                aria-pressed={flaggedOnly}
              >
                <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                  <path d="M12 2.5l2.9 6.6 7.1.7-5.4 4.8 1.6 7-6.2-3.8-6.2 3.8 1.6-7-5.4-4.8 7.1-.7z" />
                </svg>
              </button>
              <button className="ghost-button icon-only" onClick={() => loadFolder(activeFolder)} title="Aktualisieren" aria-label="Aktualisieren">
                <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                  <path d="M21 12a9 9 0 1 1-2.64-6.36" />
                  <path d="M21 3v6h-6" />
                </svg>
              </button>
            </div>
          </header>

          <div className="search-box">
            <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
              <circle cx="11" cy="11" r="7" />
              <path d="m21 21-4.3-4.3" />
            </svg>
            <input
              ref={searchInputRef}
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder="Nachrichten durchsuchen (/)"
              aria-label="Nachrichten durchsuchen"
            />
          </div>

          {(error || notice) && (
            <div
              className={error ? "inline-message error" : "inline-message success"}
              role="status"
              aria-live="polite"
            >
              {error || notice}
            </div>
          )}

          <div className="message-list">
            {isLoading && visibleMails.length === 0 && (
              <div className="message-list-skeleton">
                {[0, 1, 2, 3, 4].map((key) => (
                  <div className="skeleton-row" key={key}>
                    <div className="skeleton-avatar" />
                    <div className="skeleton-lines">
                      <div className="skeleton-line short" />
                      <div className="skeleton-line" />
                      <div className="skeleton-line long" />
                    </div>
                  </div>
                ))}
              </div>
            )}

            {!isLoading && !folderExists && (
              <div className="empty-list">
                <svg width="32" height="32" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
                  <path d="M4 7h16v13H4zM4 7l8-4 8 4" />
                </svg>
                <h3>Ordner nicht vorhanden</h3>
                <p>
                  Dieses Postfach hat noch keinen &quot;{activeFolder.label}&quot;-Ordner auf dem Mailserver.
                </p>
              </div>
            )}

            {!isLoading && folderExists && visibleMails.length === 0 && (
              <div className="empty-list">
                <svg width="32" height="32" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
                  <path d="M4 4h16v10.5l-2.2 3.7a2 2 0 0 1-1.72.98H7.92a2 2 0 0 1-1.72-.98L4 14.5V4Z" />
                  <path d="M4 4l8 7 8-7" />
                </svg>
                <h3>{unreadOnly ? "Keine ungelesenen Nachrichten" : "Keine Nachrichten"}</h3>
                <p>{unreadOnly ? "Du hast alles gelesen." : "Dieser Ordner ist leer."}</p>
              </div>
            )}

            {visibleMails.map((mail) => {
              const sender = getSenderAddress(mail, activeFolder.mailbox);
              const isSelected = String(selectedMail?.uid) === String(mail.uid);
              return (
                <div
                  key={String(mail.uid)}
                  className={`message-row ${isSelected ? "selected" : ""} ${!mail.seen ? "unread" : ""}`}
                  role="button"
                  tabIndex={0}
                  onClick={() => selectMail(mail)}
                  onKeyDown={(event) => {
                    if (event.key === "Enter" || event.key === " ") {
                      event.preventDefault();
                      selectMail(mail);
                    }
                  }}
                  draggable
                  onDragStart={(event) => {
                    event.dataTransfer.setData("text/mailux-uid", String(mail.uid));
                    event.dataTransfer.effectAllowed = "move";
                  }}
                  onContextMenu={(event) => {
                    event.preventDefault();
                    setContextMenu({ x: event.clientX, y: event.clientY, mail });
                  }}
                >
                  <span className="message-avatar">{initialsOf(sender.name)}</span>
                  <span className="message-row-body">
                    <span className="message-row-top">
                      <strong>{sender.name}</strong>
                      <span className="message-date">{formatListDate(mail.date)}</span>
                    </span>
                    <span className="message-subject">{mail.subject || "(ohne Betreff)"}</span>
                    <span className="message-snippet">{plainPreview(mail) || "Keine Vorschau verfügbar."}</span>
                    {mail.attachments.length > 0 && (
                      <span className="message-meta-row">
                        <span className="attachment-indicator">
                          <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                            <path d="M21.44 11.05l-9.19 9.19a5 5 0 0 1-7.07-7.07l9.19-9.19a3.5 3.5 0 0 1 4.95 4.95L10.13 17.1a2 2 0 0 1-2.83-2.83l8.49-8.48" />
                          </svg>
                          {mail.attachments.length}
                        </span>
                      </span>
                    )}
                  </span>
                  <button
                    type="button"
                    className={`message-star ${mail.flagged ? "active" : ""}`}
                    onClick={(event) => {
                      event.stopPropagation();
                      handleToggleFlag(mail);
                    }}
                    title={mail.flagged ? "Markierung entfernen" : "Als wichtig markieren"}
                    aria-pressed={mail.flagged}
                  >
                    <svg width="15" height="15" viewBox="0 0 24 24" fill={mail.flagged ? "currentColor" : "none"} stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
                      <path d="M12 2.5l2.9 6.6 7.1.7-5.4 4.8 1.6 7-6.2-3.8-6.2 3.8 1.6-7-5.4-4.8 7.1-.7z" />
                    </svg>
                  </button>
                </div>
              );
            })}
          </div>
        </section>
      )}

      {activeView === "settings" ? (
        <SettingsPanel session={session} onSettingsChange={setMySettings} />
      ) : activeView === "admin" ? (
        <AdminPanel session={session} />
      ) : (
        <main className="reader-panel">
          {selectedMail ? (
            <>
              <header className="reader-header">
                <div className="reader-heading">
                  <span className="reader-avatar">{initialsOf(selectedAddress?.name ?? "?")}</span>
                  <div>
                    <h1>{selectedMail.subject || "(ohne Betreff)"}</h1>
                    <p>
                      <strong>{selectedAddress?.name}</strong>
                      {selectedAddress?.email && selectedAddress.email !== selectedAddress.name && (
                        <span className="reader-address"> &lt;{selectedAddress.email}&gt;</span>
                      )}
                      {selectedMail.to && (
                        <>
                          {" "}
                          · an <strong>{selectedMail.to}</strong>
                        </>
                      )}
                    </p>
                    <p className="reader-date">{formatFullDate(selectedMail.date)}</p>
                  </div>
                </div>

                <div className="reader-actions">
                  <button
                    className={`ghost-button icon-only star-filter-button ${selectedMail.flagged ? "active" : ""}`}
                    onClick={() => handleToggleFlag(selectedMail)}
                    title={selectedMail.flagged ? "Markierung entfernen" : "Als wichtig markieren"}
                    aria-pressed={selectedMail.flagged}
                  >
                    <svg width="16" height="16" viewBox="0 0 24 24" fill={selectedMail.flagged ? "currentColor" : "none"} stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
                      <path d="M12 2.5l2.9 6.6 7.1.7-5.4 4.8 1.6 7-6.2-3.8-6.2 3.8 1.6-7-5.4-4.8 7.1-.7z" />
                    </svg>
                  </button>
                  <button className="ghost-button" onClick={() => openReply(selectedMail)}>
                    Antworten
                  </button>
                  <button
                    className="danger-button"
                    onClick={() => handleDelete(selectedMail)}
                    title={isTrash ? "Endgültig löschen" : "In den Papierkorb verschieben"}
                  >
                    {isTrash ? "Endgültig löschen" : "Löschen"}
                  </button>
                </div>
              </header>

              {selectedMail.attachments.length > 0 && (
                <div className="attachment-list">
                  {selectedMail.attachments.map((attachment) => (
                    <span className="attachment-chip" key={attachment.index}>
                      <button
                        type="button"
                        onClick={() =>
                          handleDownloadAttachment(selectedMail, attachment.index, attachment.filename)
                        }
                        title={`${attachment.filename} herunterladen`}
                      >
                        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                          <path d="M21.44 11.05l-9.19 9.19a5 5 0 0 1-7.07-7.07l9.19-9.19a3.5 3.5 0 0 1 4.95 4.95L10.13 17.1a2 2 0 0 1-2.83-2.83l8.49-8.48" />
                        </svg>
                        <span className="attachment-name">{attachment.filename}</span>
                        <span className="attachment-size">{formatBytes(attachment.size)}</span>
                      </button>
                    </span>
                  ))}
                </div>
              )}

              <article className="message-body">
                {selectedMail.html ? (
                  <MailIframe key={String(selectedMail.uid)} html={selectedMail.html} />
                ) : (
                  <pre>{selectedMail.text || "Diese Nachricht hat keinen lesbaren Inhalt."}</pre>
                )}

                {replyOpen && (
                  <form className="inline-reply" onSubmit={handleSend}>
                    <header>
                      <span>
                        Antwort an <strong>{selectedAddress?.name}</strong>
                      </span>
                      <button
                        type="button"
                        className="icon-button"
                        onClick={() => setReplyOpen(false)}
                        aria-label="Antwort verwerfen"
                      >
                        ×
                      </button>
                    </header>
                    {senders.length > 1 && (
                      <div className="compose-body compose-from-row">
                        <select
                          className="compose-from"
                          value={compose.from}
                          onChange={(event) => setCompose((prev) => ({ ...prev, from: event.target.value }))}
                          aria-label="Absender"
                        >
                          {senders.map((address) => (
                            <option key={address} value={address}>
                              Von: {address}
                            </option>
                          ))}
                        </select>
                      </div>
                    )}
                    <div className="compose-body">
                      <RichTextEditor
                        initialHtml={compose.html}
                        onChange={(html) => setCompose((prev) => ({ ...prev, html }))}
                        placeholder="Antwort schreiben…"
                        templates={templates}
                      />
                    </div>
                    <footer>
                      <button type="button" className="ghost-button" onClick={() => setReplyOpen(false)}>
                        Verwerfen
                      </button>
                      <button className="primary-button" disabled={isSending}>
                        {isSending ? "Sende…" : "Senden"}
                      </button>
                    </footer>
                  </form>
                )}
              </article>
            </>
          ) : (
            <div className="empty-reader">
              <svg width="40" height="40" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
                <path d="M4 4h16v10.5l-2.2 3.7a2 2 0 0 1-1.72.98H7.92a2 2 0 0 1-1.72-.98L4 14.5V4Z" />
                <path d="M4 4l8 7 8-7" />
              </svg>
              <h2>Keine Nachricht ausgewählt</h2>
              <p>Wähle links eine Nachricht aus oder aktualisiere den Ordner.</p>
            </div>
          )}
        </main>
      )}

      {composeOpen && (
        <div
          className="compose-overlay"
          role="dialog"
          aria-modal="true"
          onMouseDown={(event) => {
            if (event.target === event.currentTarget) setComposeOpen(false);
          }}
        >
          <form
            className={`compose-window compose-window--message ${isDroppingFile ? "dropping" : ""}`}
            onSubmit={handleSend}
            onDragOver={(event) => {
              event.preventDefault();
              setIsDroppingFile(true);
            }}
            onDragLeave={() => setIsDroppingFile(false)}
            onDrop={handleComposeDrop}
          >
            <header>
              <strong>Neue Nachricht</strong>
              <button
                type="button"
                className="icon-button"
                onClick={() => setComposeOpen(false)}
                aria-label="Schließen"
              >
                ×
              </button>
            </header>

            <div className="compose-body">
              {senders.length > 1 && (
                <select
                  className="compose-from"
                  value={compose.from}
                  onChange={(event) => setCompose({ ...compose, from: event.target.value })}
                  aria-label="Absender"
                >
                  {senders.map((address) => (
                    <option key={address} value={address}>
                      Von: {address}
                    </option>
                  ))}
                </select>
              )}
              <input
                value={compose.to}
                onChange={(event) => setCompose({ ...compose, to: event.target.value })}
                placeholder="An"
                aria-label="Empfänger"
                required
              />

              {!showCcBcc && (
                <button
                  type="button"
                  className="text-button compose-cc-toggle"
                  onClick={() => setShowCcBcc(true)}
                >
                  Cc/Bcc hinzufügen
                </button>
              )}

              {showCcBcc && (
                <>
                  <input
                    value={compose.cc}
                    onChange={(event) => setCompose({ ...compose, cc: event.target.value })}
                    placeholder="Cc"
                    aria-label="Cc"
                  />
                  <input
                    value={compose.bcc}
                    onChange={(event) => setCompose({ ...compose, bcc: event.target.value })}
                    placeholder="Bcc"
                    aria-label="Bcc"
                  />
                </>
              )}

              <input
                value={compose.subject}
                onChange={(event) => setCompose({ ...compose, subject: event.target.value })}
                placeholder="Betreff"
                aria-label="Betreff"
              />
              <RichTextEditor
                initialHtml={compose.html}
                onChange={(html) => setCompose((prev) => ({ ...prev, html }))}
                placeholder="Nachricht schreiben… (Dateien lassen sich auch hierher ziehen)"
                templates={templates}
              />

              {(compose.attachments ?? []).length > 0 && (
                <div className="attachment-list">
                  {(compose.attachments ?? []).map((file, index) => (
                    <span className="attachment-chip pending" key={`${file.name}-${index}`}>
                      <span className="attachment-name">{file.name}</span>
                      <span className="attachment-size">{formatBytes(file.size)}</span>
                      <button
                        type="button"
                        className="remove-attachment"
                        onClick={() => removeAttachment(index)}
                        aria-label={`${file.name} entfernen`}
                        title="Entfernen"
                      >
                        ×
                      </button>
                    </span>
                  ))}
                </div>
              )}
            </div>

            <input
              ref={fileInputRef}
              type="file"
              multiple
              className="compose-attach-input"
              onChange={(event) => {
                if (event.target.files) addAttachments(event.target.files);
                event.target.value = "";
              }}
            />

            <footer>
              <div className="compose-footer-actions">
                <button
                  type="button"
                  className="icon-button"
                  onClick={() => fileInputRef.current?.click()}
                  title="Datei anhängen"
                  aria-label="Datei anhängen"
                >
                  <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                    <path d="M21.44 11.05l-9.19 9.19a5 5 0 0 1-7.07-7.07l9.19-9.19a3.5 3.5 0 0 1 4.95 4.95L10.13 17.1a2 2 0 0 1-2.83-2.83l8.49-8.48" />
                  </svg>
                </button>
                <button type="button" className="ghost-button" onClick={() => setComposeOpen(false)}>
                  Abbrechen
                </button>
              </div>
              <button className="primary-button" disabled={isSending}>
                {isSending ? "Sende…" : "Senden"}
              </button>
            </footer>
          </form>
        </div>
      )}

      {contextMenu && (
        <div
          className="context-menu"
          style={{ top: contextMenu.y, left: contextMenu.x }}
          onClick={(event) => event.stopPropagation()}
          onContextMenu={(event) => event.preventDefault()}
          role="menu"
        >
          <button
            type="button"
            className="context-menu-item"
            onClick={() => {
              selectMail(contextMenu.mail);
              setContextMenu(null);
            }}
          >
            Öffnen
          </button>
          <button
            type="button"
            className="context-menu-item"
            onClick={() => handleToggleRead(contextMenu.mail)}
          >
            {contextMenu.mail.seen ? "Als ungelesen markieren" : "Als gelesen markieren"}
          </button>
          <button
            type="button"
            className="context-menu-item"
            onClick={() => handleToggleFlag(contextMenu.mail)}
          >
            {contextMenu.mail.flagged ? "Markierung entfernen" : "Als wichtig markieren"}
          </button>

          <div className="context-menu-divider" />
          <div className="context-menu-heading">Verschieben nach</div>
          {allFolders
            .filter((folder) => folder.mailbox !== activeFolder.mailbox)
            .map((folder) => (
              <button
                key={folder.mailbox}
                type="button"
                className="context-menu-item"
                onClick={() => handleMoveMail(contextMenu.mail, folder.mailbox)}
              >
                {folder.label}
              </button>
            ))}

          <div className="context-menu-divider" />
          <button
            type="button"
            className="context-menu-item danger"
            onClick={() => {
              const mail = contextMenu.mail;
              setContextMenu(null);
              handleDelete(mail);
            }}
          >
            {isTrash ? "Endgültig löschen" : "Löschen"}
          </button>
        </div>
      )}
    </div>
  );
}
