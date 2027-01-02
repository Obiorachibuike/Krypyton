import { useState } from "react";
import { Link } from "react-router-dom";
import CodeCard from "../components/CodeCard.jsx";

const FIB = `fn fib(n: i64) -> i64 {
  if n < 2 {
    return n;
  }
  return fib(n - 1) + fib(n - 2);
}

say fib(10);`;

const EXAMPLES = {
  functions: {
    file: "functions.kr",
    code: `fn sum_to(limit: i64) -> i64 {
  let total: i64 = 0;
  let i: i64 = 1;
  while i <= limit {
    total += i;
    i += 1;
  }
  return total;
}

say sum_to(100);`,
    output: "5050",
  },
  structs: {
    file: "structs.kr",
    code: `struct Point { x: i64, y: i64 }

enum Dir { North, South, East, West }

let p: Point = Point { x: 3, y: 4 };
p.x += 10;
say p.x;
say p.y;

let d: Dir = Dir.East;
match d {
  Dir.North => { say "North"; }
  Dir.South => { say "South"; }
  Dir.East  => { say "East"; }
  Dir.West  => { say "West"; }
}`,
    output: "13\n4\nEast",
  },
  methods: {
    file: "methods.kr",
    code: `struct Person { name: string, age: i64 }
impl Person {
  fn new(name: string, age: i64) -> Person { return Person { name: name, age: age }; }
  fn greet(&self) -> string { return "Hello, " + self.name; }
  fn birthday(&mut self) -> void { self.age = self.age + 1; }
}

let p = Person.new("Ada", 36);
say p.greet();
p.birthday();
say p.age;`,
    output: "Hello, Ada\n37",
  },
  generics: {
    file: "generics.kr",
    code: `fn id<T>(x: T) -> T { return x; }

say id(42);
say id("hi");

let o = some(7);
say isSome(o);
say unwrapOr(o, 0);

let n: Option<i64> = none();
say isNone(n);
say unwrapOr(n, 42);`,
    output: "42\nhi\ntrue\n7\ntrue\n42",
  },
  concurrency: {
    file: "concurrency.kr",
    code: `fn worker(ch: chan<i64>) {
  send(ch, 21 * 2);
}

let ch = chan<i64>();
let side = dup(ch);
let t = spawn worker(side);
say recv(ch);
join(t);`,
    output: "42",
  },
};

const FEATURES = [
  {
    icon: "🦀",
    title: "Ownership & borrowing",
    body: (
      <>
        Move semantics for non-Copy values, shared <code>&amp;T</code> and
        exclusive <code>&amp;mut T</code> references, non-lexical borrow
        regions. Use-after-move, double borrows, and cross-thread references are
        compile errors.
      </>
    ),
  },
  {
    icon: "🧹",
    title: "Deterministic destruction",
    body: (
      <>
        Owned strings, structs, and arrays are freed exactly once, at explicit{" "}
        <code>drop(x)</code> points — in the interpreter and both native
        backends alike.
      </>
    ),
  },
  {
    icon: "◆",
    title: "Generics, Option & Result",
    body: (
      <>
        Generic functions and structs by monomorphization —{" "}
        <code>Pair&lt;i64&gt;</code>, <code>id&lt;T&gt;(x: T)</code> — plus
        built-in <code>Option&lt;T&gt;</code> and{" "}
        <code>Result&lt;T, E&gt;</code> with <code>some</code>/<code>none</code>
        /<code>ok</code>/<code>err</code>.
      </>
    ),
  },
  {
    icon: "🧩",
    title: "Methods & impl blocks",
    body: (
      <>
        Object-oriented style, systems discipline:{" "}
        <code>impl Person {"{ fn greet(&amp;self) ..."}</code> with{" "}
        <code>self</code> / <code>&amp;self</code> /{" "}
        <code>&amp;mut self</code> receivers, associated constructors like{" "}
        <code>Person.new(...)</code> — plus built-in array methods (
        <code>sum</code>, <code>sort</code>, <code>join</code>, the invented{" "}
        <code>rotate</code>) that obey the same borrow rules.
      </>
    ),
  },
  {
    icon: "🎯",
    title: "Refinement-lite integers",
    body: (
      <>
        <code>i64[0, 100]</code> carries its range in the type. Ranges are
        checked at conversion points — in the checker, the IR (
        <code>checkrange</code>), and the native code.
      </>
    ),
  },
  {
    icon: "🔐",
    title: "Capability declarations",
    body: (
      <>
        <code>needs {"{ io, hash }"}</code> declares what a function requires;
        the checker enforces it transitively, and the CLI can grant a restricted
        set (<code>KRY6002</code> when ungranted).
      </>
    ),
  },
  {
    icon: "🧵",
    title: "spawn & channels",
    body: (
      <>
        Thread-based concurrency with typed channels:{" "}
        <code>spawn task(args)</code>, <code>send</code>/<code>recv</code>,{" "}
        <code>dup</code> channel handles, <code>join</code> tasks. No references
        may cross threads.
      </>
    ),
  },
  {
    icon: "⚙️",
    title: "Native C & LLVM backends",
    body: (
      <>
        Both backends generate code from the verified KIR — not the AST. C11
        output for any C compiler; LLVM IR for Clang. Compiled programs need no
        Node.js.
      </>
    ),
  },
  {
    icon: "🌍",
    title: "Length-aware UTF-8 strings",
    body: (
      <>
        Strings know their byte length; embedded NULs are ordinary data.{" "}
        <code>len</code> counts bytes, while indexing and <code>slice</code>{" "}
        count Unicode code points.
      </>
    ),
  },
];

const INSTALL = `git clone https://github.com/Obiorachibuike/Krypyton.git
cd Krypyton
npm install
npm test                      # build the compiler, run the suite

node dist/cli.js run examples/hello.kr
node dist/cli.js build examples/functions.kr --backend c -o functions
./functions`;

export default function Landing() {
  const [tab, setTab] = useState("functions");
  const example = EXAMPLES[tab];

  return (
    <main>
      <div className="wrap hero">
        <span className="badge">
          STATICALLY TYPED · OWNERSHIP · NATIVE C &amp; LLVM
        </span>
        <h1>
          Systems programming with{" "}
          <span className="grad">checked ownership</span> and honest semantics.
        </h1>
        <p className="lead">
          Krypton is a compiled, general-purpose language inspired by Rust's
          ownership and borrowing — with deterministic destruction, generics,{" "}
          <code>Option</code>/<code>Result</code>, methods via{" "}
          <code>impl</code> blocks, refinement-lite bounded integers,
          capability declarations, and two verified native backends.
        </p>
        <div className="hero-cta">
          <Link className="btn btn-primary" to="/docs">
            Read the documentation →
          </Link>
          <a className="btn btn-ghost" href="#examples">
            See examples
          </a>
        </div>
        <p className="hero-note">
          Try it in 30 seconds: clone the repo, <code>npm install</code>, then{" "}
          <code>node dist/cli.js run examples/hello.kr</code>
        </p>
        <div className="hero-code">
          <CodeCard title="fib.kr" code={FIB} output="55" />
        </div>
      </div>

      <section className="block" id="features">
        <div className="wrap">
          <h2>Everything checked before it runs</h2>
          <p className="sub">
            Krypton programs go through the type checker, ownership checker, and
            a verified intermediate representation (KIR) before any backend sees
            them. If it compiles, the invalid programs already didn't.
          </p>
          <div className="grid">
            {FEATURES.map((f) => (
              <div className="card" key={f.title}>
                <div className="icon" aria-hidden="true">
                  {f.icon}
                </div>
                <h3>{f.title}</h3>
                <p>{f.body}</p>
              </div>
            ))}
          </div>
        </div>
      </section>

      <section className="block" id="examples">
        <div className="wrap">
          <h2>Code that reads like it sounds</h2>
          <p className="sub">
            Four small programs, four corners of the language. Every snippet
            here is real, runnable Krypton — full explanations live in the{" "}
            <Link to="/docs">documentation</Link>.
          </p>
          <div className="tabs" role="tablist" aria-label="Example programs">
            {[
              ["functions", "Functions"],
              ["structs", "Structs & match"],
              ["methods", "Methods & impl"],
              ["generics", "Generics & Option"],
              ["concurrency", "Concurrency"],
            ].map(([id, label]) => (
              <button
                key={id}
                className={`tab-btn${tab === id ? " active" : ""}`}
                role="tab"
                aria-selected={tab === id}
                onClick={() => setTab(id)}
              >
                {label}
              </button>
            ))}
          </div>
          <CodeCard
            title={example.file}
            code={example.code}
            output={example.output}
          />
        </div>
      </section>

      <section className="block" id="backends">
        <div className="wrap">
          <h2>One verified IR, two native backends</h2>
          <p className="sub">
            Every program is lowered to KIR (Krypton's typed CFG intermediate
            representation), verified, optionally optimised (constant folding,
            CSE, DCE) — and only then handed to a backend. Unverified IR never
            reaches code generation (<code>KRY0002</code>).
          </p>
          <div className="pipeline" aria-label="Compilation pipeline">
            <div className="pipe-step">
              <b>Source</b>
              <span>.kr file</span>
            </div>
            <div className="pipe-arrow">→</div>
            <div className="pipe-step">
              <b>Check</b>
              <span>types · ownership · needs</span>
            </div>
            <div className="pipe-arrow">→</div>
            <div className="pipe-step">
              <b>KIR</b>
              <span>verified typed IR</span>
            </div>
            <div className="pipe-arrow">→</div>
            <div className="pipe-step">
              <b>C11 / LLVM IR</b>
              <span>from KIR</span>
            </div>
            <div className="pipe-arrow">→</div>
            <div className="pipe-step">
              <b>Native</b>
              <span>gcc/cc or clang</span>
            </div>
          </div>
          <div style={{ height: 26 }}></div>
          <div className="grid">
            <div className="card">
              <h3>Generated C11</h3>
              <p>
                <code>krypton build prog.kr --backend c</code> — self-contained
                C11 plus the small runtime (
                <code>runtime/krypton_runtime.c</code>) for SHA-256. Works with
                GCC, Clang, or any C11 compiler. Concurrency included.
              </p>
            </div>
            <div className="card">
              <h3>LLVM IR</h3>
              <p>
                <code>krypton build prog.kr --backend llvm</code> (default) —
                opaque-pointer IR for Clang 17+. Concurrency programs are
                rejected with <code>KRY3102</code> (use the C backend) until
                LLVM thread lowering lands.
              </p>
            </div>
            <div className="card">
              <h3>Interpreter &amp; KIR dump</h3>
              <p>
                <code>krypton run prog.kr</code> executes directly for
                development; <code>krypton emit-kir prog.kr</code> prints the
                verified IR, optimised in release mode.
              </p>
            </div>
          </div>
        </div>
      </section>

      <section className="block" id="learn">
        <div className="wrap">
          <h2>Learn the language, section by section</h2>
          <p className="sub">
            The documentation explains every feature — variables, functions,
            types, structs, ownership, concurrency — with examples you can
            run. Every snippet is executed by the test suite, so what you
            read is exactly what runs:
          </p>
          <div className="grid">
            {[
              [
                "/docs#variables",
                "Variables & constants",
                "let/const, optional annotations, block scope and shadowing.",
              ],
              [
                "/docs#types",
                "Types & operators",
                "i64, f64, string, bool, [T; N] arrays, references — and casts.",
              ],
              [
                "/docs#functions",
                "Functions",
                "Typed parameters and returns, recursion, say, and calling conventions.",
              ],
              [
                "/docs#structs",
                "Structs, enums & match",
                "Records, unit enums, exhaustive matching with a wildcard arm.",
              ],
              [
                "/docs#methods",
                "Methods & impl blocks",
                "self / &self / &mut self receivers, Person.new(…), array methods like sort and rotate.",
              ],
              [
                "/docs#ownership",
                "Ownership & borrowing",
                "Moves, &T / &mut T, non-lexical regions — the checked core of the language.",
              ],
              [
                "/docs#generics",
                "Generics, Option & Result",
                "Monomorphized generics and null-free error handling with some/none/ok/err.",
              ],
              [
                "/docs#concurrency",
                "Concurrency",
                "spawn, typed channels, dup and join — with no references across threads.",
              ],
            ].map(([to, title, body]) => (
              <Link
                key={to}
                className="card"
                to={to}
                style={{ textDecoration: "none", color: "inherit" }}
              >
                <h3>{title} →</h3>
                <p>{body}</p>
              </Link>
            ))}
          </div>
        </div>
      </section>

      <section className="block" id="roadmap">
        <div className="wrap">
          <h2>Where Krypton goes next</h2>
          <p className="sub">
            Milestones are ordered by dependency. Completed stages are
            shipped and tested end-to-end (check → run → native execution);
            the rest is the honest backlog.
          </p>
          <div className="grid">
            <div className="card">
              <h3>✓ Shipped — drop flags &amp; release optimisation</h3>
              <p>
                Conditionally consumed values are destroyed exactly once on
                every path, and <code>--opt release</code> optimises through
                the verified KIR before native codegen.
              </p>
            </div>
            <div className="card">
              <h3>✓ Shipped — methods &amp; array methods</h3>
              <p>
                <code>impl</code> blocks for structs and enums, plus built-in
                array methods (<code>sort</code>, <code>join</code>,{" "}
                <code>sum</code>, the invented <code>rotate</code>) — all
                desugared to plain calls the backends already understand.
              </p>
            </div>
            <div className="card">
              <h3>Next — Vec, Map &amp; byte buffers</h3>
              <p>
                Dynamic collections and byte buffers, plus string channels —
                the foundation everything downstream builds on.
              </p>
            </div>
            <div className="card">
              <h3>Then — closures, iterators &amp; <code>for</code></h3>
              <p>
                First-class functions with captures, iteration protocols,{" "}
                <code>for</code> loops, and the <code>?</code> operator for
                unwrapping <code>Option</code>/<code>Result</code> in place.
              </p>
            </div>
            <div className="card">
              <h3>Then — stdlib modules behind <code>needs</code></h3>
              <p>
                <code>io</code>/<code>fs</code>/<code>time</code> modules whose
                effects are declared with capability clauses and granted by
                the CLI — where <code>needs {"{ … }"}</code> really pays off.
              </p>
            </div>
            <div className="card">
              <h3>Later — WebAssembly target</h3>
              <p>
                A WASM backend from the same verified KIR — the platform
                story that then carries smart contracts.
              </p>
            </div>
          </div>
        </div>
      </section>

      <section className="block" id="install">
        <div className="wrap install-box">
          <h2 style={{ textAlign: "center" }}>Build your first program</h2>
          <p
            className="sub"
            style={{
              textAlign: "center",
              marginLeft: "auto",
              marginRight: "auto",
            }}
          >
            Requires Node.js 20+. Native builds additionally need Clang 17+ (
            <code>--backend llvm</code>) or any C11 compiler (
            <code>--backend c</code>).
          </p>
          <CodeCard title="terminal" code={INSTALL} />
          <p style={{ textAlign: "center", marginTop: 28 }}>
            <Link className="btn btn-primary" to="/docs">
              Read the full documentation →
            </Link>
          </p>
        </div>
      </section>

      <section className="block" style={{ paddingTop: 0 }}>
        <div className="wrap">
          <div className="honest">
            <h3>Honest status</h3>
            <ul>
              <li>
                Krypton is a working vertical slice (293 tests, CI-verified
                native C + LLVM), <b>not yet a production language</b>.
                Semantics that differ between engines are documented, never
                hidden.
              </li>
              <li>
                Not yet implemented: closures, dynamic collections (fixed-size
                arrays only), traits, string channels, FFI, WebAssembly. The
                Cranelift backend is a frozen protocol with a scaffold helper.
              </li>
              <li>
                Destruction is deterministic for strings/structs/arrays —
                runtime drop flags destroy conditionally consumed values
                exactly once on every path.
              </li>
            </ul>
            <p style={{ margin: "16px 0 0" }}>
              <Link to="/docs#limitations">
                Read the documented limitations →
              </Link>
            </p>
          </div>
        </div>
      </section>
    </main>
  );
}
