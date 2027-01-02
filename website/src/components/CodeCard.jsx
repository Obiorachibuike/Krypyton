import { useState } from "react";

/**
 * A terminal-style code block with copy button and optional output.
 * `code` and `output` are plain strings (React escapes them safely);
 * multi-line output uses "\n".
 */
export default function CodeCard({ title = "code", code, output }) {
  const [copied, setCopied] = useState(false);

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(code);
    } catch {
      const ta = document.createElement("textarea");
      ta.value = code;
      document.body.appendChild(ta);
      ta.select();
      try {
        document.execCommand("copy");
      } catch {
        /* clipboard unavailable */
      }
      document.body.removeChild(ta);
    }
    setCopied(true);
    setTimeout(() => setCopied(false), 1600);
  };

  return (
    <div className="code-card">
      <div className="code-head">
        <span className="dot r"></span>
        <span className="dot y"></span>
        <span className="dot g"></span>
        <span className="file">{title}</span>
        <button type="button" className="copy-btn" onClick={copy}>
          {copied ? "Copied!" : "Copy"}
        </button>
      </div>
      <pre className="code">
        <code>{code}</code>
      </pre>
      {output ? <div className="output">{output}</div> : null}
    </div>
  );
}
