import { Link } from "react-router-dom";

const REPO = "https://github.com/Obiorachibuike/Krypyton";

export default function Footer() {
  return (
    <footer className="site">
      <div className="wrap">
        <div className="footer-grid">
          <div>
            <h4>Krypton</h4>
            <Link to="/">Landing page</Link>
            <Link to="/docs">Documentation</Link>
            <Link to="/docs#getting-started">Getting started</Link>
            <Link to="/docs#cli">CLI reference</Link>
            <Link to="/docs#limitations">Limitations</Link>
          </div>
          <div>
            <h4>Project</h4>
            <a href={REPO} target="_blank" rel="noopener">
              GitHub repository
            </a>
            <a
              href={`${REPO}/blob/main/CHANGELOG.md`}
              target="_blank"
              rel="noopener"
            >
              Changelog
            </a>
            <a
              href={`${REPO}/blob/main/ROADMAP.md`}
              target="_blank"
              rel="noopener"
            >
              Roadmap
            </a>
          </div>
          <div>
            <h4>Deep docs (in the repo)</h4>
            <a
              href={`${REPO}/blob/main/LANGUAGE-SPEC.md`}
              target="_blank"
              rel="noopener"
            >
              Language specification
            </a>
            <a
              href={`${REPO}/blob/main/TYPE-SYSTEM.md`}
              target="_blank"
              rel="noopener"
            >
              Type system
            </a>
            <a
              href={`${REPO}/blob/main/OWNERSHIP-AND-BORROWING.md`}
              target="_blank"
              rel="noopener"
            >
              Ownership &amp; borrowing
            </a>
            <a
              href={`${REPO}/blob/main/ERROR-CODES.md`}
              target="_blank"
              rel="noopener"
            >
              Error codes
            </a>
          </div>
        </div>
        <p className="footer-note">
          Krypton v0.5.1 · Statically typed, owned, and native. · ©{" "}
          {new Date().getFullYear()} the Krypton contributors
        </p>
      </div>
    </footer>
  );
}
