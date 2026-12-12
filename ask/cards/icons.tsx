export type IconName =
  | "alert"
  | "arrowRight"
  | "branch"
  | "check"
  | "clock"
  | "code"
  | "copy"
  | "download"
  | "eye"
  | "fileCog"
  | "flag"
  | "folder"
  | "git"
  | "history"
  | "inbox"
  | "library"
  | "merge"
  | "minus"
  | "pencil"
  | "pin"
  | "plug"
  | "plus"
  | "pointer"
  | "refresh"
  | "search"
  | "swap"
  | "terminal"
  | "trash"
  | "user"
  | "warn"
  | "window"
  | "x";

interface IconProps {
  name: IconName;
  size?: "sm" | "md";
}

// Lucide line icon shapes (ISC license, ui/LICENSE-lucide.txt), inline so nothing loads at runtime.
export function Icon({ name, size = "md" }: IconProps) {
  const cls = size === "sm" ? "ask-icon ask-icon-sm" : "ask-icon";
  return (
    <svg
      className={cls}
      viewBox="0 0 24 24"
      aria-hidden="true"
      focusable="false"
    >
      {renderShapes(name)}
    </svg>
  );
}

function renderShapes(name: IconName) {
  switch (name) {
    case "pencil":
      return (
        <>
          <path d="M21.174 6.812a1 1 0 0 0-3.986-3.987L3.842 16.174a2 2 0 0 0-.5.83l-1.321 4.352a.5.5 0 0 0 .623.622l4.353-1.32a2 2 0 0 0 .83-.497z" />
          <path d="m15 5 4 4" />
        </>
      );
    case "pin":
      return (
        <>
          <path d="M12 17v5" />
          <path d="M9 10.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V7a1 1 0 0 1 1-1 2 2 0 0 0 0-4H8a2 2 0 0 0 0 4 1 1 0 0 1 1 1z" />
        </>
      );
    case "copy":
      return (
        <>
          <rect width="14" height="14" x="8" y="8" rx="2" ry="2" />
          <path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2" />
        </>
      );
    case "plus":
      return (
        <>
          <path d="M5 12h14" />
          <path d="M12 5v14" />
        </>
      );
    case "history":
      return (
        <>
          <path d="M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8" />
          <path d="M3 3v5h5" />
          <path d="M12 7v5l4 2" />
        </>
      );
    case "window":
      return (
        <>
          <rect x="2" y="4" width="20" height="16" rx="2" />
          <path d="M14 4v4" />
          <path d="M18 4v4" />
          <path d="M2 8h20" />
        </>
      );
    case "terminal":
      return (
        <>
          <path d="m7 11 2-2-2-2" />
          <path d="M11 13h4" />
          <rect width="18" height="18" x="3" y="3" rx="2" ry="2" />
        </>
      );
    case "pointer":
      return (
        <path d="M13.97 15.76a3 3 0 0 1 1.8-1.8l5.71-2.08a1 1 0 0 0-.1-1.8l-17-7a1 1 0 0 0-1.3 1.3l7 17a1 1 0 0 0 1.86-.04z" />
      );
    case "code":
      return (
        <>
          <path d="m18 16 4-4-4-4" />
          <path d="m6 8-4 4 4 4" />
          <path d="m14.5 4-5 16" />
        </>
      );
    case "user":
      return (
        <>
          <path d="M19 21v-2a4 4 0 0 0-4-4H9a4 4 0 0 0-4 4v2" />
          <circle cx="12" cy="7" r="4" />
        </>
      );
    case "download":
      return (
        <>
          <path d="M12 15V3" />
          <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
          <path d="m7 10 5 5 5-5" />
        </>
      );
    case "plug":
      return (
        <>
          <path d="M12 22v-5" />
          <path d="M15 8V2" />
          <path d="M17 8a1 1 0 0 1 1 1v4a4 4 0 0 1-4 4h-4a4 4 0 0 1-4-4V9a1 1 0 0 1 1-1z" />
          <path d="M9 8V2" />
        </>
      );
    case "inbox":
      return (
        <>
          <polyline points="22 12 16 12 14 15 10 15 8 12 2 12" />
          <path d="M5.45 5.11 2 12v6a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-6l-3.45-6.89A2 2 0 0 0 16.76 4H7.24a2 2 0 0 0-1.79 1.11" />
        </>
      );
    case "library":
      return (
        <>
          <path d="m16 6 4 14" />
          <path d="M12 6v14" />
          <path d="M8 8v12" />
          <path d="M4 4v16" />
        </>
      );
    case "check":
      return <path d="M20 6 9 17l-5-5" />;
    case "x":
      return (
        <>
          <path d="M18 6 6 18" />
          <path d="m6 6 12 12" />
        </>
      );
    case "trash":
      return (
        <>
          <path d="M10 11v6" />
          <path d="M14 11v6" />
          <path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6" />
          <path d="M3 6h18" />
          <path d="M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2" />
        </>
      );
    case "fileCog":
      return (
        <>
          <path d="M15 8a1 1 0 0 1-1-1V2a2.4 2.4 0 0 1 1.704.706l3.588 3.588A2.4 2.4 0 0 1 20 8z" />
          <path d="M20 8v12a2 2 0 0 1-2 2h-4.182" />
          <path d="m3.305 19.53.923-.382" />
          <path d="M4 10.592V4a2 2 0 0 1 2-2h8" />
          <path d="m4.228 16.852-.924-.383" />
          <path d="m5.852 15.228-.383-.923" />
          <path d="m5.852 20.772-.383.924" />
          <path d="m8.148 15.228.383-.923" />
          <path d="m8.53 21.696-.382-.924" />
          <path d="m9.773 16.852.922-.383" />
          <path d="m9.773 19.148.922.383" />
          <circle cx="7" cy="18" r="3" />
        </>
      );
    case "eye":
      return (
        <>
          <path d="M3 7V5a2 2 0 0 1 2-2h2" />
          <path d="M17 3h2a2 2 0 0 1 2 2v2" />
          <path d="M21 17v2a2 2 0 0 1-2 2h-2" />
          <path d="M7 21H5a2 2 0 0 1-2-2v-2" />
          <circle cx="12" cy="12" r="1" />
          <path d="M18.944 12.33a1 1 0 0 0 0-.66 7.5 7.5 0 0 0-13.888 0 1 1 0 0 0 0 .66 7.5 7.5 0 0 0 13.888 0" />
        </>
      );
    case "folder":
      return (
        <path d="M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z" />
      );
    case "git":
      return (
        <>
          <circle cx="12" cy="12" r="3" />
          <line x1="3" x2="9" y1="12" y2="12" />
          <line x1="15" x2="21" y1="12" y2="12" />
        </>
      );
    case "branch":
      return (
        <>
          <line x1="6" x2="6" y1="3" y2="15" />
          <circle cx="18" cy="6" r="3" />
          <circle cx="6" cy="18" r="3" />
          <path d="M18 9a9 9 0 0 1-9 9" />
        </>
      );
    case "merge":
      return (
        <>
          <circle cx="18" cy="18" r="3" />
          <circle cx="6" cy="6" r="3" />
          <path d="M6 21V9a9 9 0 0 0 9 9" />
        </>
      );
    case "alert":
      return (
        <>
          <path d="M20 13c0 5-3.5 7.5-7.66 8.95a1 1 0 0 1-.67-.01C7.5 20.5 4 18 4 13V6a1 1 0 0 1 1-1c2 0 4.5-1.2 6.24-2.72a1.17 1.17 0 0 1 1.52 0C14.51 3.81 17 5 19 5a1 1 0 0 1 1 1z" />
          <path d="M12 8v4" />
          <path d="M12 16h.01" />
        </>
      );
    case "flag":
      return (
        <path d="M4 22V4a1 1 0 0 1 .4-.8A6 6 0 0 1 8 2c3 0 5 2 7.333 2q2 0 3.067-.8A1 1 0 0 1 20 4v10a1 1 0 0 1-.4.8A6 6 0 0 1 16 16c-3 0-5-2-8-2a6 6 0 0 0-4 1.528" />
      );
    case "search":
      return (
        <>
          <path d="m21 21-4.34-4.34" />
          <circle cx="11" cy="11" r="8" />
        </>
      );
    case "minus":
      return <path d="M5 12h14" />;
    case "warn":
      return (
        <>
          <path d="m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3" />
          <path d="M12 9v4" />
          <path d="M12 17h.01" />
        </>
      );
    case "arrowRight":
      return (
        <>
          <path d="M5 12h14" />
          <path d="m12 5 7 7-7 7" />
        </>
      );
    case "clock":
      return (
        <>
          <circle cx="12" cy="12" r="10" />
          <polyline points="12 6 12 12 16 14" />
        </>
      );
    case "refresh":
      return (
        <>
          <path d="M3 12a9 9 0 0 1 9-9 9.75 9.75 0 0 1 6.74 2.74L21 8" />
          <path d="M21 3v5h-5" />
          <path d="M21 12a9 9 0 0 1-9 9 9.75 9.75 0 0 1-6.74-2.74L3 16" />
          <path d="M8 16H3v5" />
        </>
      );
    case "swap":
      return (
        <>
          <path d="m16 3 4 4-4 4" />
          <path d="M20 7H4" />
          <path d="m8 21-4-4 4-4" />
          <path d="M4 17h16" />
        </>
      );
  }
}

const WRITER_ICONS: Readonly<Record<string, IconName>> = {
  "claude-desktop": "window",
  "claude-code": "terminal",
  cursor: "pointer",
  codex: "code",
  user: "user",
  "import-claude": "download",
  "import-chatgpt": "download",
};

export function writerIconName(writer: string): IconName {
  return WRITER_ICONS[writer] ?? "plug";
}
