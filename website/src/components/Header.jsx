import { useState } from "react";
import { Link, NavLink, useLocation } from "react-router-dom";
import Logo from "./Logo.jsx";

export default function Header() {
  const [open, setOpen] = useState(false);
  const { pathname } = useLocation();
  const close = () => setOpen(false);

  return (
    <header className="site">
      <div className="wrap nav">
        <Link
          className="brand"
          to="/"
          onClick={close}
          aria-label="Krypton home"
        >
          <Logo />
          Krypton <span className="ver">v0.5.1</span>
        </Link>
        <button
          className="nav-toggle"
          aria-expanded={open ? "true" : "false"}
          aria-label="Toggle navigation"
          onClick={() => setOpen((v) => !v)}
        >
          ☰ Menu
        </button>
        <nav className={`nav-links${open ? " open" : ""}`} aria-label="Primary">
          <Link
            to="/"
            onClick={close}
            className={pathname === "/" ? "active" : undefined}
          >
            Home
          </Link>
          <Link to="/#features" onClick={close}>
            Features
          </Link>
          <Link to="/#examples" onClick={close}>
            Examples
          </Link>
          <Link to="/#roadmap" onClick={close}>
            Roadmap
          </Link>
          <NavLink to="/docs" onClick={close}>
            Documentation
          </NavLink>
          <a
            href="https://github.com/Obiorachibuike/Krypyton"
            target="_blank"
            rel="noopener"
          >
            GitHub ↗
          </a>
          <Link
            className="btn btn-primary btn-small"
            to="/docs#getting-started"
            onClick={close}
          >
            Get started
          </Link>
        </nav>
      </div>
    </header>
  );
}
