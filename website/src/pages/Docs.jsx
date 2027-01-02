import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import CodeCard from "../components/CodeCard.jsx";

// Documentation page. Section content generated from the verified
// static docs (examples re-checked against the interpreter).

export default function Docs() {
  const [active, setActive] = useState("");

  useEffect(() => {
    const links = document.querySelectorAll(".docs-side a[href^='#']");
    const byId = {};
    links.forEach((a) => (byId[a.getAttribute("href").slice(1)] = a));
    const observer = new IntersectionObserver(
      (entries) => {
        entries.forEach((entry) => {
          if (entry.isIntersecting) setActive(entry.target.id);
        });
      },
      { rootMargin: "-30% 0px -60% 0px" },
    );
    document
      .querySelectorAll(".doc-sec[id]")
      .forEach((sec) => observer.observe(sec));
    return () => observer.disconnect();
  }, []);

  return (
    <div className="docs-shell">
      <aside className="docs-side" aria-label="Documentation sections">
        <h5>Start here</h5>
        <a
          href="#getting-started"
          className={active === "getting-started" ? "active" : undefined}
        >
          Getting started
        </a>
        <a
          href="#hello-world"
          className={active === "hello-world" ? "active" : undefined}
        >
          Hello, Krypton
        </a>
        <a
          href="#comments"
          className={active === "comments" ? "active" : undefined}
        >
          Comments
        </a>
        <h5>The language</h5>
        <a
          href="#variables"
          className={active === "variables" ? "active" : undefined}
        >
          Variables &amp; constants
        </a>
        <a href="#types" className={active === "types" ? "active" : undefined}>
          Types
        </a>
        <a
          href="#operators"
          className={active === "operators" ? "active" : undefined}
        >
          Operators &amp; casting
        </a>
        <a
          href="#strings"
          className={active === "strings" ? "active" : undefined}
        >
          Strings
        </a>
        <a
          href="#booleans"
          className={active === "booleans" ? "active" : undefined}
        >
          Booleans &amp; logic
        </a>
        <a
          href="#control-flow"
          className={active === "control-flow" ? "active" : undefined}
        >
          Control flow
        </a>
        <a
          href="#functions"
          className={active === "functions" ? "active" : undefined}
        >
          Functions
        </a>
        <a
          href="#arrays"
          className={active === "arrays" ? "active" : undefined}
        >
          Arrays
        </a>
        <a
          href="#structs"
          className={active === "structs" ? "active" : undefined}
        >
          Structs
        </a>
        <a href="#enums" className={active === "enums" ? "active" : undefined}>
          Enums &amp; match
        </a>
        <a
          href="#methods"
          className={active === "methods" ? "active" : undefined}
        >
          Methods (impl)
        </a>
        <h5>Ownership & beyond</h5>
        <a
          href="#ownership"
          className={active === "ownership" ? "active" : undefined}
        >
          Ownership &amp; borrowing
        </a>
        <a
          href="#destruction"
          className={active === "destruction" ? "active" : undefined}
        >
          Deterministic drop
        </a>
        <a
          href="#generics"
          className={active === "generics" ? "active" : undefined}
        >
          Generics
        </a>
        <a
          href="#option-result"
          className={active === "option-result" ? "active" : undefined}
        >
          Option &amp; Result
        </a>
        <a
          href="#refinements"
          className={active === "refinements" ? "active" : undefined}
        >
          Refined integers
        </a>
        <a
          href="#capabilities"
          className={active === "capabilities" ? "active" : undefined}
        >
          Capabilities (needs)
        </a>
        <a
          href="#concurrency"
          className={active === "concurrency" ? "active" : undefined}
        >
          Concurrency
        </a>
        <a
          href="#modules"
          className={active === "modules" ? "active" : undefined}
        >
          Modules (import)
        </a>
        <h5>Reference</h5>
        <a
          href="#builtins"
          className={active === "builtins" ? "active" : undefined}
        >
          Built-in functions
        </a>
        <a href="#cli" className={active === "cli" ? "active" : undefined}>
          CLI commands
        </a>
        <a
          href="#backends"
          className={active === "backends" ? "active" : undefined}
        >
          Backends &amp; profiles
        </a>
        <a
          href="#errors"
          className={active === "errors" ? "active" : undefined}
        >
          Errors
        </a>
        <a
          href="#limitations"
          className={active === "limitations" ? "active" : undefined}
        >
          Limitations &amp; roadmap
        </a>
      </aside>
      <main className="docs-main">
        <h1>Krypton documentation</h1>
        <p className="lede">
          Everything about the language — variables, types, functions, structs,
          ownership, generics, concurrency — with examples you can run. New
          here? Start at <a href="#getting-started">Getting started</a> and read
          top to bottom.
        </p>
        <section className="doc-sec" id="getting-started">
          <h2>Getting started</h2>
          <p>
            Krypton needs <b>Node.js 20+</b> to build and run the compiler.
            Native builds additionally need <b>Clang 17+</b> (default LLVM
            backend) or any <b>C11 compiler</b> such as GCC (
            <code>--backend c</code>). Compiled programs are standalone
            executables — they do not need Node.js.
          </p>
          <CodeCard
            title="terminal"
            code={
              "git clone https://github.com/Obiorachibuike/Krypyton.git\ncd Krypyton\nnpm install\nnpm test                         # build the compiler + run the test suite\n\nnode dist/cli.js run examples/hello.kr\nnode dist/cli.js check examples/functions.kr\nnode dist/cli.js build examples/functions.kr --backend c -o functions\n./functions"
            }
          />
          <p>
            Source files use the <code>.kr</code> extension (the legacy{" "}
            <code>.cbs</code> extension is also accepted). A program is a
            sequence of top-level statements plus top-level declarations (
            <code>fn</code>, <code>struct</code>, <code>enum</code>,{" "}
            <code>import</code>). There is no required <code>main</code>{" "}
            function — top-level statements run in order, and <code>main</code>{" "}
            is a reserved name you cannot declare yourself.
          </p>
          <div className="callout tip">
            <b>Two ways to run:</b> <code>krypton run</code> uses the
            development interpreter (great while learning);{" "}
            <code>krypton build</code> produces a native executable via
            generated C or LLVM IR. Both must agree — the test suite enforces
            it.
          </div>
        </section>
        <section className="doc-sec" id="hello-world">
          <h2>Hello, Krypton</h2>
          <p>
            <code>say</code> is Krypton's output statement. It takes one
            expression and prints it followed by a newline:
          </p>
          <CodeCard
            title="hello.kr"
            code={'say "Hello from Krypton!";\nsay 6 * 7;\nsay true;'}
            output={"Hello from Krypton!\n42\ntrue"}
          />
          <p>
            Semicolons are optional statement terminators — the examples use
            them, but <code>say "hi"</code> on its own line works too.
          </p>
        </section>
        <section className="doc-sec" id="comments">
          <h2>Comments</h2>
          <p>
            Both <code>#</code> and <code>//</code> start a comment that runs to
            the end of the line:
          </p>
          <CodeCard
            title="comments.kr"
            code={
              "# hash comment\n// slash comment\nlet x = 1;   # trailing comment\nsay x;"
            }
            output={"1"}
          />
        </section>
        <section className="doc-sec" id="variables">
          <h2>Variables &amp; constants</h2>
          <p>
            <code>let</code> declares a mutable variable; <code>const</code>{" "}
            declares an immutable one. The type annotation is optional — the
            checker infers the type from the initializer — but writing it is
            good style for public-facing values:
          </p>
          <CodeCard
            title="variables.kr"
            code={
              'let name = "Ada";\nlet age: i64 = 36;\nconst PI_APPROX: f64 = 3.14;\n\nage += 1;\nsay name;\nsay age;\nsay PI_APPROX;'
            }
            output={"Ada\n37\n3.14"}
          />
          <h3>Assignment &amp; compound assignment</h3>
          <p>
            Variables, struct fields (<code>p.x</code>), array elements (
            <code>a[1]</code>), and dereferenced references (<code>*r</code>)
            are all assignable places. Compound operators{" "}
            <code>+= -= *= /= %=</code> work anywhere plain <code>=</code> does:
          </p>
          <CodeCard
            title="assignment.kr"
            code={
              "let total = 10;\ntotal += 5;    # 15\ntotal *= 2;    # 30\ntotal -= 6;    # 24\nsay total;"
            }
            output={"24"}
          />
          <h3>Block scope &amp; shadowing</h3>
          <p>
            A{" "}
            <code>
              {"{"} … {"}"}
            </code>{" "}
            block introduces a scope. Declaring a variable with the same name
            inside shadows the outer one until the block ends:
          </p>
          <CodeCard
            title="scope.kr"
            code={"let x: i64 = 1;\n{\n  let x: i64 = 2;\n  say x;\n}\nsay x;"}
            output={"2\n1"}
          />
          <div className="callout warn">
            <b>Constants are forever:</b> assigning to a <code>const</code> is a
            compile-time error (<code>KRY4007</code>), in every engine.
          </div>
        </section>
        <section className="doc-sec" id="types">
          <h2>Types</h2>
          <p>
            Krypton is statically typed: every value has a known type before the
            program runs, and mixing types is an error rather than a runtime
            surprise.
          </p>
          <table>
            <tr>
              <th>Type</th>
              <th>Meaning</th>
              <th>Example</th>
            </tr>
            <tr>
              <td>
                <code>i64</code>
              </td>
              <td>
                64-bit signed integer. Native execution wraps modulo 2⁶⁴; the
                AST-level literals are arbitrary precision.{" "}
                <code>INT64_MIN / -1</code> traps natively.
              </td>
              <td>
                <code>let n: i64 = -42;</code>
              </td>
            </tr>
            <tr>
              <td>
                <code>f64</code>
              </td>
              <td>64-bit floating point, IEEE-754 double.</td>
              <td>
                <code>let x: f64 = 2.5e-2;</code>
              </td>
            </tr>
            <tr>
              <td>
                <code>string</code>
              </td>
              <td>
                Length-aware UTF-8 text; embedded NUL (<code>\0</code>) is
                ordinary data, never a terminator.
              </td>
              <td>
                <code>let s = "héllo";</code>
              </td>
            </tr>
            <tr>
              <td>
                <code>bool</code>
              </td>
              <td>
                <code>true</code> / <code>false</code>.
              </td>
              <td>
                <code>let ok: bool = 1 &lt; 2;</code>
              </td>
            </tr>
            <tr>
              <td>
                <code>void</code>
              </td>
              <td>Function return type for "returns nothing".</td>
              <td>
                <code>
                  fn log(s: string) -&gt; void {"{"} … {"}"}
                </code>
              </td>
            </tr>
            <tr>
              <td>
                <code>[T; N]</code>
              </td>
              <td>
                Fixed-size array of <code>N</code> elements of type{" "}
                <code>T</code> (1 ≤ N ≤ 1,000,000). Arrays nest.
              </td>
              <td>
                <code>[i64; 4]</code>, <code>[[i64; 2]; 3]</code>
              </td>
            </tr>
            <tr>
              <td>
                <code>&amp;T</code> / <code>&amp;mut T</code>
              </td>
              <td>Shared / exclusive mutable reference (borrowing).</td>
              <td>
                <code>&amp;Point</code>, <code>&amp;mut i64</code>
              </td>
            </tr>
            <tr>
              <td>
                <code>chan&lt;T&gt;</code>
              </td>
              <td>
                Typed channel; <code>T</code> is <code>i64</code>,{" "}
                <code>f64</code>, or <code>bool</code>.
              </td>
              <td>
                <code>chan&lt;i64&gt;</code>
              </td>
            </tr>
            <tr>
              <td>
                <code>task</code>
              </td>
              <td>
                Handle returned by <code>spawn</code>.
              </td>
              <td>
                <code>let t: task = spawn …;</code>
              </td>
            </tr>
            <tr>
              <td>Struct / enum names</td>
              <td>User-declared compound types.</td>
              <td>
                <code>Point</code>, <code>Dir</code>
              </td>
            </tr>
            <tr>
              <td>
                <code>Option&lt;T&gt;</code> / <code>Result&lt;T, E&gt;</code>
              </td>
              <td>
                Built-in generic containers for "maybe a value" and "value or
                error".
              </td>
              <td>
                <code>Option&lt;i64&gt;</code>,{" "}
                <code>Result&lt;i64, string&gt;</code>
              </td>
            </tr>
            <tr>
              <td>
                <code>i64[lo,hi]</code>
              </td>
              <td>
                Refined integer: an <code>i64</code> proven/checked to lie in{" "}
                <code>[lo, hi]</code>.
              </td>
              <td>
                <code>i64[0, 100]</code>
              </td>
            </tr>
            <tr>
              <td>
                <code>number</code> (legacy)
              </td>
              <td>
                Accepted only on <code>let</code>/<code>const</code>{" "}
                declarations; the variable takes the initializer's concrete type
                (<code>i64</code> or <code>f64</code>). Rejected for
                parameters/returns.
              </td>
              <td>
                <code>let x: number = 1.5;</code>
              </td>
            </tr>
          </table>
          <p>
            Integer literals are decimal; floats support an exponent (
            <code>1e3</code>, <code>2.5e-2</code>). In arithmetic, an{" "}
            <code>i64</code> mixed with an <code>f64</code> promotes to{" "}
            <code>f64</code>; but assignment, arguments, and returns never
            convert implicitly — there you write an explicit cast (next
            section).
          </p>
        </section>
        <section className="doc-sec" id="operators">
          <h2>Operators &amp; casting</h2>
          <p>
            Arithmetic <code>+ - * / %</code>, comparison{" "}
            <code>&lt; &lt;= &gt; &gt;= == !=</code>, logical{" "}
            <code>&amp;&amp; || !</code> (short-circuiting), unary minus, and
            parentheses for grouping. Integer division truncates toward zero;{" "}
            <code>%</code> is the matching remainder:
          </p>
          <CodeCard
            title="operators.kr"
            code={
              "say 7 + 2;      # 9\nsay 7 / 2;      # 3   (integer division)\nsay 7 % 2;      # 1\nsay 7.0 / 2;    # 3.5 — i64/f64 mix promotes to f64\nsay 1 + 2.5;    # 3.5"
            }
            output={"9\n3\n1\n3.5\n3.5"}
          />
          <p>
            The last two lines mix <code>i64</code> and <code>f64</code> — in
            arithmetic the <code>i64</code> side promotes to <code>f64</code>{" "}
            (LANGUAGE-SPEC §10). Promotion stops at statement boundaries
            though: assigning, passing, or returning an <code>i64</code> where
            an <code>f64</code> is expected is a compile error (KRY3004 /
            KRY3008). For deliberate conversions, you write the cast.{" "}
            <code>i64(x)</code> truncates toward zero, <code>f64(x)</code>{" "}
            converts exactly for in-range values:
          </p>
          <CodeCard
            title="casts.kr"
            code={
              "say 7.0 / f64(2);\nsay f64(1) + 2.5;\nsay i64(9.7);\nsay f64(9);"
            }
            output={"3.5\n3.5\n9\n9"}
          />
          <div className="callout warn">
            <b>Division by zero:</b> the interpreter reports{" "}
            <code>KRY5001</code>; natively it is undefined behaviour (integer)
            exactly as in C. Guard your denominators.
          </div>
          <p>
            <code>+</code> and <code>+=</code> also concatenate strings (see{" "}
            <a href="#strings">Strings</a>). String <code>==</code>/
            <code>!=</code> compare length and bytes, so embedded NULs compare
            correctly.
          </p>
        </section>
        <section className="doc-sec" id="strings">
          <h2>Strings</h2>
          <p>
            Strings are <b>length-aware UTF-8 values</b>: they store their exact
            byte length, so embedded NUL bytes (<code>\0</code> escape, or a raw
            NUL in the source) are preserved in every engine and never truncate.
            Supported escapes: <code>\n \t \r \0 \" \\</code>.
          </p>
          <CodeCard
            title="strings.kr"
            code={
              'let s = "foo" + "bytes";\ns += "!";\nsay s;\nsay len(s);\nsay s[1];\nsay slice(s, 0, 3);\nsay chars(s);\nsay s == "foobytes!";'
            }
            output={"foobytes!\n9\no\nfoo\n9\ntrue"}
          />
          <h3>Bytes vs code points (read this!)</h3>
          <ul>
            <li>
              <code>len(s)</code> counts <b>UTF-8 bytes</b>:{" "}
              <code>len("héllo")</code> is <code>6</code>, because{" "}
              <code>é</code> takes two bytes.
            </li>
            <li>
              <code>s[i]</code>, <code>slice(s, a, b)</code>, and{" "}
              <code>chars(s)</code> count <b>Unicode code points</b>:{" "}
              <code>"héllo"[1]</code> is <code>"é"</code> and{" "}
              <code>chars("héllo")</code> is <code>5</code>.
            </li>
            <li>
              Out-of-range indices abort/interrupt with an error (interpreter{" "}
              <code>KRY5006</code>/<code>KRY5007</code>; native builds abort) —
              never silent garbage.
            </li>
            <li>
              Strings are immutable: <code>s[1] = "x"</code> is rejected (
              <code>KRY4013</code>). Concatenate to build new ones.
            </li>
          </ul>
          <CodeCard
            title="unicode.kr"
            code={
              'let greeting = "héllo";\nsay len(greeting);     # bytes\nsay chars(greeting);   # code points\nsay greeting[1];       # é\nsay slice(greeting, 1, 3);  # él'
            }
            output={"6\n5\né\nél"}
          />
        </section>
        <section className="doc-sec" id="booleans">
          <h2>Booleans &amp; logic</h2>
          <p>
            <code>&amp;&amp;</code> and <code>||</code> short-circuit: the right
            operand only evaluates when needed. This is observable, and useful
            for guarding divisions:
          </p>
          <CodeCard
            title="logic.kr"
            code={
              'fn side() -> bool {\n  say "side evaluated";\n  return true;\n}\n\nsay false && side();   # right side skipped\nsay true || side();    # right side skipped\nsay !(1 < 2);'
            }
            output={"false\ntrue\nfalse"}
          />
          <p>
            Conditions in <code>if</code>/<code>while</code> must be{" "}
            <code>bool</code> — there is no truthiness. <code>1 &lt; 2</code>{" "}
            prints as <code>true</code>.
          </p>
        </section>
        <section className="doc-sec" id="control-flow">
          <h2>Control flow</h2>
          <h3>
            <code>if</code> / <code>else</code>
          </h3>
          <CodeCard
            title="if.kr"
            code={
              'let n = 7;\nif n % 2 == 0 {\n  say "even";\n} else {\n  say "odd";\n}'
            }
            output={"odd"}
          />
          <h3>
            <code>while</code>
          </h3>
          <CodeCard
            title="while.kr"
            code={
              "let i = 1;\nlet total = 0;\nwhile i <= 4 {\n  total += i;\n  i += 1;\n}\nsay total;"
            }
            output={"10"}
          />
          <p>
            There is deliberately no <code>for</code> loop yet (iterators are on
            the roadmap). Blocks are also expressions' homes: variables declared
            inside a block go out of scope at its end (see{" "}
            <a href="#variables">shadowing</a>).
          </p>
        </section>
        <section className="doc-sec" id="functions">
          <h2>Functions</h2>
          <p>
            Functions are declared at the top level with{" "}
            <code>
              fn name(params) -&gt; ReturnType {"{"} … {"}"}
            </code>
            . Parameters need types; the return type is required (use{" "}
            <code>-&gt; void</code> when there is none). Recursion, mutual
            recursion, and calling functions defined later in the file all work:
          </p>
          <CodeCard
            title="functions.kr"
            code={
              'fn fib(n: i64) -> i64 {\n  if n < 2 {\n    return n;\n  }\n  return fib(n - 1) + fib(n - 2);\n}\n\nfn greet(name: string) -> string {\n  return "Hello, " + name + "!";\n}\n\nsay fib(10);\nsay greet("Krypton");'
            }
            output={"55\nHello, Krypton!"}
          />
          <ul>
            <li>
              <code>return expr;</code> exits with a value; <code>return;</code>{" "}
              (or falling off the end) works for <code>void</code> functions.
            </li>
            <li>
              Arguments are passed by value. Non-Copy arguments (strings,
              structs, arrays) are <b>moved</b> — the caller can't use them
              afterwards (see <a href="#ownership">Ownership</a>). Pass{" "}
              <code>&amp;T</code>/<code>&amp;mut T</code> to borrow instead.
            </li>
            <li>
              Only named functions (yours or built-ins) can be called — there
              are no function values or closures yet.
            </li>
            <li>
              <code>main</code> is reserved and cannot be declared.
            </li>
          </ul>
        </section>
        <section className="doc-sec" id="arrays">
          <h2>Arrays</h2>
          <p>
            Fixed-size arrays: the length is part of the type (
            <code>[T; N]</code>), indexing is bounds-checked in the interpreter
            (<code>KRY5006</code>) and aborts natively — same visible effect,
            immediate termination:
          </p>
          <CodeCard
            title="arrays.kr"
            code={
              "const scores: [i64; 4] = [10, 20, 30, 40];\nsay scores[0] + scores[1] + scores[2] + scores[3];\nsay len(scores);\n\nlet marks = [5, 6, 7];\nmarks[1] = 99;\nsay marks[1];\nsay len(marks);\n\nlet board: [[i64; 2]; 2] = [[1, 2], [3, 4]];\nsay board[1][0] + board[0][1];"
            }
            output={"100\n4\n99\n3\n5"}
          />
          <p>
            Arrays can be struct fields, parameters, and return values.{" "}
            <code>len(arr)</code> is the fixed length. There are no dynamic
            collections yet — <code>Vec</code>/<code>Map</code> are planned (see{" "}
            <a href="#limitations">Limitations</a>).
          </p>
        </section>
        <section className="doc-sec" id="structs">
          <h2>Structs</h2>
          <p>
            Declare a record type with comma-separated fields, then build values
            with a struct literal. Fields are accessed with <code>.</code> and
            are assignable places:
          </p>
          <CodeCard
            title="structs.kr"
            code={
              "struct Point { x: i64, y: i64 }\n\nlet p: Point = Point { x: 3, y: 4 };\np.x += 10;\nsay p.x;\nsay p.y;"
            }
            output={"13\n4"}
          />
          <p>
            Structs nest (a field can be another struct type, including arrays
            and strings), and generic structs exist too (
            <code>
              struct Pair&lt;T&gt; {"{"} first: T, second: T {"}"}
            </code>
            ). Moving a struct moves its owned fields with it.
          </p>
        </section>
        <section className="doc-sec" id="enums">
          <h2>
            Enums &amp; <code>match</code>
          </h2>
          <p>
            Enums are unit-variant types (a tag = variant index). Build values
            as <code>Enum.Variant</code>, compare them with <code>==</code>, and
            dispatch exhaustively with <code>match</code> — arms are{" "}
            <code>
              Enum.Variant =&gt; {"{"} … {"}"}
            </code>{" "}
            or the catch-all <code>_</code>:
          </p>
          <CodeCard
            title="enums.kr"
            code={
              'enum Dir { North, South, East, West }\n\nlet d: Dir = Dir.East;\nmatch d {\n  Dir.North => { say "North"; }\n  Dir.South => { say "South"; }\n  Dir.East  => { say "East"; }\n  Dir.West  => { say "West"; }\n}'
            }
            output={"East"}
          />
          <p>
            <code>say Dir.East;</code> prints <code>East</code>. Enums are Copy
            values. (For data-carrying variants, use the built-in generic{" "}
            <code>Option</code>/<code>Result</code> — next sections.)
          </p>
        </section>
        <section className="doc-sec" id="methods">
          <h2>Methods &amp; <code>impl</code> blocks</h2>
          <p>
            Attach behaviour to a struct or enum type with an{" "}
            <code>impl</code> block. The receiver kind decides how the value
            is passed — <code>self</code> moves it, <code>&amp;self</code>{" "}
            borrows it shared, <code>&amp;mut self</code> borrows it mutably —
            and a function with no receiver is an associated function, called
            on the type itself (<code>Person.new(...)</code>):
          </p>
          <CodeCard
            title="methods.kr"
            code={
              'struct Person { name: string, age: i64 }\nimpl Person {\n  fn new(name: string, age: i64) -> Person { return Person { name: name, age: age }; }\n  fn greet(&self) -> string { return "Hello, " + self.name; }\n  fn birthday(&mut self) -> void { self.age = self.age + 1; }\n}\nlet p = Person.new("Ada", 36);\nsay p.greet();\np.birthday();\nsay p.age;'
            }
            output={"Hello, Ada\n37"}
          />
          <p>
            The checker desugars each call to a plain function call (the
            receiver becomes argument 0), so methods run identically in the
            interpreter and both native backends. Arrays and strings get
            built-in methods the same way — including mutating ones, and{" "}
            <code>rotate(k)</code>, invented for Krypton (left rotation,{" "}
            <code>k</code> normalized modulo the length):
          </p>
          <CodeCard
            title="array-methods.kr"
            code={
              'let nums: [i64; 5] = [5, 2, 8, 2, 9];\nsay nums.sum();\nsay nums.contains(8);\nnums.sort();\nsay nums[0];\nsay nums[4];\nnums.rotate(2);\nsay nums[0];\nlet parts: [string; 3] = ["a", "b", "c"];\nsay parts.join(", ");'
            }
            output={"26\ntrue\n2\n9\n5\na, b, c"}
          />
          <p>
            Also: <code>len()</code>, <code>is_empty()</code>,{" "}
            <code>index_of(x)</code>, <code>count(x)</code>,{" "}
            <code>first()</code>/<code>last()</code> (returning{" "}
            <code>Option</code>), <code>min()</code>/<code>max()</code>,{" "}
            <code>reverse()</code>, <code>fill(x)</code>,{" "}
            <code>swap(i, j)</code> — and <code>s.len()</code> for strings.
            Unknown methods are <code>KRY3022</code> errors listing what
            exists.
          </p>
        </section>
        <section className="doc-sec" id="ownership">
          <h2>Ownership &amp; borrowing</h2>
          <p>
            This is Krypton's Rust-inspired core. The rules are checked at
            compile time, in every engine:
          </p>
          <ul>
            <li>
              <b>Copy types</b> (<code>i64</code>, <code>f64</code>,{" "}
              <code>bool</code>, plain enums) copy on assignment and pass. Using
              the original afterwards is fine.
            </li>
            <li>
              <b>Non-Copy types</b> (<code>string</code>, structs, arrays){" "}
              <b>move</b>: the old variable becomes unusable (
              <code>KRY4001</code> on later use). Passing a string to a function
              moves it too.
            </li>
            <li>
              <b>Borrowing:</b> <code>&amp;x</code> creates a shared reference (
              <code>&amp;T</code>), <code>&amp;mut x</code> an exclusive one (
              <code>&amp;mut T</code>). While borrowed, the owner can't be used
              inconsistently: either <b>many shared</b> references <i>or</i>{" "}
              <b>one mutable</b>, never both (non-lexical regions — the borrow
              ends at its last use).
            </li>
            <li>
              Dereference with <code>*r</code> to read or write through a
              reference.
            </li>
          </ul>
          <CodeCard
            title="borrowing.kr"
            code={
              "struct Point { x: i64, y: i64 }\n\nfn bump(p: &mut i64) -> void {\n  *p += 1;\n}\n\nfn get_x(pt: &Point) -> i64 {\n  return pt.x;\n}\n\nlet counter: i64 = 41;\nbump(&mut counter);\nsay counter;          # 42 — bump wrote through the reference\n\nlet p = Point { x: 3, y: 4 };\nsay get_x(&p);        # shared borrow for the call"
            }
            output={"42\n3"}
          />
          <div className="callout warn">
            <b>Deliberately narrower than Rust:</b> no reference-typed struct
            fields (<code>KRY4012</code>), no closures capturing borrows, no
            explicit lifetimes, no traits. References may never cross threads (
            <code>spawn</code> arguments are moved by value).
          </div>
        </section>
        <section className="doc-sec" id="destruction">
          <h2>Deterministic drop</h2>
          <p>
            Owned values are destroyed <b>exactly once</b>, at explicit{" "}
            <code>drop(x)</code> points — deterministically, in the interpreter
            and both native backends. After <code>drop</code>, the variable is a
            tombstone: using it again is a compile error (<code>KRY4015</code>{" "}
            family), and freeing twice is impossible by construction.
          </p>
          <CodeCard
            title="drop.kr"
            code={
              'let s = "owned buffer";\nsay s;\ndrop(s);    # buffer freed here, exactly once'
            }
            output={"owned buffer"}
          />
          <p>
            Concatenation results are owned (<code>owned = 1</code> in the
            runtime representation); literals are not, and dropping them is a
            no-op in native code. Values consumed on only some control-flow
            paths are destroyed exactly once on every path (Stage 6a runtime
            drop flags guard each drop). Known limit: channels/spawn packs
            aren't freed natively yet.
          </p>
        </section>
        <section className="doc-sec" id="generics">
          <h2>Generics</h2>
          <p>
            Functions and structs can take type parameters in{" "}
            <code>&lt;T, …&gt;</code>. Krypton implements generics by{" "}
            <b>monomorphization</b>: each concrete instantiation becomes an
            ordinary declaration the checker (and every backend) can verify:
          </p>
          <CodeCard
            title="generics.kr"
            code={
              'fn id<T>(x: T) -> T { return x; }\n\nstruct Pair<T> { first: T, second: T }\n\nlet p = Pair<i64> { first: id(20), second: id(22) };\nsay p.first + p.second;\nsay id("hi");'
            }
            output={"42\nhi"}
          />
          <p>
            Template bodies may move their <code>T</code> parameters even when
            the concrete clone can't — the monomorphized clone is re-checked
            with real ownership rules. Type arguments are written explicitly on
            struct literals (
            <code>
              Pair&lt;i64&gt; {"{"} … {"}"}
            </code>
            ) and inferred on calls where possible.
          </p>
        </section>
        <section className="doc-sec" id="option-result">
          <h2>Option &amp; Result</h2>
          <p>
            Two built-in generic containers replace null pointers and
            exceptions:
          </p>
          <table>
            <tr>
              <th>Function</th>
              <th>Type</th>
              <th>Meaning</th>
            </tr>
            <tr>
              <td>
                <code>some(x)</code>
              </td>
              <td>
                <code>Option&lt;T&gt;</code>
              </td>
              <td>Present value.</td>
            </tr>
            <tr>
              <td>
                <code>none()</code>
              </td>
              <td>
                <code>Option&lt;T&gt;</code>
              </td>
              <td>
                Absent value. Payload type comes from the expected type
                (annotation/return/parameter) — otherwise the checker asks you
                to annotate (<code>KRY3004</code>).
              </td>
            </tr>
            <tr>
              <td>
                <code>ok(x)</code> / <code>err(e)</code>
              </td>
              <td>
                <code>Result&lt;T, E&gt;</code>
              </td>
              <td>
                Success / failure. The other payload type comes from context.
              </td>
            </tr>
            <tr>
              <td>
                <code>isSome(o)</code> / <code>isNone(o)</code>
              </td>
              <td>
                <code>bool</code>
              </td>
              <td>
                Test an <code>Option</code> (borrows it).
              </td>
            </tr>
            <tr>
              <td>
                <code>isOk(r)</code> / <code>isErr(r)</code>
              </td>
              <td>
                <code>bool</code>
              </td>
              <td>
                Test a <code>Result</code> (borrows it).
              </td>
            </tr>
            <tr>
              <td>
                <code>unwrapOr(c, fallback)</code>
              </td>
              <td>payload type</td>
              <td>
                Payload if present, else fallback.{" "}
                <b>Consumes both arguments.</b>
              </td>
            </tr>
          </table>
          <CodeCard
            title="option.kr"
            code={
              "let o = some(7);\nsay isSome(o);\nsay unwrapOr(o, 0);\n\nlet n: Option<i64> = none();\nsay isNone(n);\nsay unwrapOr(n, 42);"
            }
            output={"true\n7\ntrue\n42"}
          />
          <CodeCard
            title="result.kr"
            code={
              'fn div(a: i64, b: i64) -> Result<i64, string> {\n  if b == 0 { return err("div0"); }\n  return ok(a / b);\n}\n\nlet r = div(10, 2);\nif isOk(r) { say unwrapOr(r, 0); }\n\nlet e = div(1, 0);\nif isErr(e) { say e.err; }'
            }
            output={"5\ndiv0"}
          />
          <p>
            <code>Option&lt;T&gt;</code> is a synthesized struct with{" "}
            <code>tag</code> (1 = some, 0 = none) and <code>value</code>;{" "}
            <code>Result&lt;T, E&gt;</code> has <code>tag</code> (1 = ok) with{" "}
            <code>ok</code>/<code>err</code> payloads — so <code>e.err</code>{" "}
            above is a real field access.
          </p>
        </section>
        <section className="doc-sec" id="refinements">
          <h2>Refined integers</h2>
          <p>
            <code>i64[lo,hi]</code> is an <code>i64</code> restricted to a range
            ("refinement-lite"). The checker enforces literals statically (
            <code>KRY4016</code>); at runtime conversion points the value is
            range-checked (<code>KRY5008</code> in the interpreter, an abort
            natively):
          </p>
          <CodeCard
            title="refined.kr"
            code={
              "fn pct(x: i64) -> i64[0, 100] { return x; }\n\nlet v: i64[0, 10] = 5;\nsay pct(v);        # 5 — in range\n\n# let bad: i64[0, 10] = 50;   # KRY4016: literal out of range\n# say pct(500);               # aborts: 500 outside [0, 100]"
            }
            output={"5"}
          />
          <p>
            Checks happen at declarations, assignments (including compound),
            call/spawn arguments, returns, and struct-literal fields — and they
            travel in the IR as <code>checkrange</code> instructions, so both
            native backends enforce them identically. This is conversion-point
            checking, not flow-sensitive narrowing: values inside the range
            don't get special treatment afterwards.
          </p>
        </section>
        <section className="doc-sec" id="capabilities">
          <h2>
            Capabilities (<code>needs</code>)
          </h2>
          <p>
            A function can declare the capabilities it needs — currently{" "}
            <code>io</code> (output) and <code>hash</code> (SHA-256) among the
            built-ins' requirements. The checker enforces requirements{" "}
            <b>transitively</b>: calling a function that needs <code>hash</code>{" "}
            makes you need it too (<code>KRY6001</code>), and unknown capability
            names are rejected (<code>KRY6003</code>):
          </p>
          <CodeCard
            title="needs.kr"
            code={
              'fn hello() needs { io } {\n  say "hi";\n}\n\nfn digest(s: string) -> string needs { hash } {\n  return sha256(s);\n}\n\nhello();\nsay digest("abc");'
            }
            output={
              "hi\nba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
            }
          />
          <p>
            At build time, <code>--capabilities io,hash</code> grants a specific
            set; building with an empty grant fails with <code>KRY6002</code> if
            the program needs more. This is the hook future stdlib modules (fs,
            network, time) will use.
          </p>
        </section>
        <section className="doc-sec" id="concurrency">
          <h2>
            Concurrency: <code>spawn</code> &amp; channels
          </h2>
          <p>
            <code>spawn fn(args)</code> starts a function on a new thread and
            returns a <code>task</code> handle. Arguments are transferred by
            value — the checker <b>moves</b> non-Copy arguments (like a channel)
            into the task, and references may not cross threads at all. Results
            come back over typed channels:
          </p>
          <CodeCard
            title="concurrency.kr"
            code={
              "fn double_task(out: chan<i64>, base: i64) -> void {\n  send(out, base * 2);\n}\n\nlet results: chan<i64> = chan<i64>();\nlet worker_side: chan<i64> = dup(results);\nlet t: task = spawn double_task(worker_side, 21);\nsay recv(results);\njoin(t);"
            }
            output={"42"}
          />
          <ul>
            <li>
              <code>chan&lt;T&gt;()</code> creates a channel (<code>T</code> ={" "}
              <code>i64</code>, <code>f64</code>, or <code>bool</code>).
            </li>
            <li>
              <code>send(ch, v)</code> / <code>recv(ch)</code> move values
              between threads.
            </li>
            <li>
              <code>dup(ch)</code> creates a second handle to the same channel —
              needed because passing a channel to <code>spawn</code> moves it (
              <code>KRY4001</code> says so; this is the idiomatic fix).
            </li>
            <li>
              <code>join(t)</code> waits for the task and consumes its handle.
            </li>
            <li>
              Channels are blocking: in the interpreter a deadlock is{" "}
              <code>KRY5005</code>; natively, builds block.
            </li>
          </ul>
          <div className="callout warn">
            <b>Backend note:</b> the C backend implements channels/tasks
            natively (pthreads). The LLVM backend rejects concurrency programs
            with <code>KRY3102</code> — use <code>--backend c</code> for
            concurrent programs.
          </div>
        </section>
        <section className="doc-sec" id="modules">
          <h2>
            Modules (<code>import</code>)
          </h2>
          <p>
            <code>import "file.kr";</code> at the top level pulls in another
            file's declarations. Paths are relative to the importing file. This
            is the mechanism the local-path package manager builds on (
            <code>krypton add/remove/update/audit</code> with{" "}
            <code>krypton.toml</code>/<code>krypton.lock</code>):
          </p>
          <CodeCard
            title="main.kr"
            code={'import "mathlib.kr";\n\nsay double(21);'}
            output={"42"}
          />
          <p>with <code>mathlib.kr</code> containing just the imported function:</p>
          <CodeCard
            title="mathlib.kr"
            code={"fn double(x: i64) -> i64 { return x * 2; }"}
          />
          <p>
            There is no central registry yet — dependencies are local paths
            only (see <a href="#limitations">Limitations</a>).
          </p>
        </section>
        <section className="doc-sec" id="builtins">
          <h2>Built-in functions</h2>
          <table>
            <tr>
              <th>Built-in</th>
              <th>Signature</th>
              <th>Notes</th>
            </tr>
            <tr>
              <td>
                <code>len(x)</code>
              </td>
              <td>string → i64 · [T; N] → i64</td>
              <td>
                Strings: <b>byte</b> length. Arrays: the fixed length.
              </td>
            </tr>
            <tr>
              <td>
                <code>chars(s)</code>
              </td>
              <td>string → i64</td>
              <td>Unicode code-point count.</td>
            </tr>
            <tr>
              <td>
                <code>slice(s, a, b)</code>
              </td>
              <td>string, i64, i64 → string</td>
              <td>
                Code points <code>[a, b)</code>. Out of range: KRY5007 / abort.
              </td>
            </tr>
            <tr>
              <td>
                <code>sha256(s)</code>
              </td>
              <td>string → string</td>
              <td>
                FIPS 180-4 SHA-256 hex digest of the exact bytes (NULs
                included). Needs the <code>hash</code> capability; standard
                runtime profile links the implementation.
              </td>
            </tr>
            <tr>
              <td>
                <code>abs(x)</code>
              </td>
              <td>i64 → i64 · f64 → f64</td>
              <td>Absolute value.</td>
            </tr>
            <tr>
              <td>
                <code>min(a, b)</code> / <code>max(a, b)</code>
              </td>
              <td>i64 or f64 → same</td>
              <td>Both arguments must share a type.</td>
            </tr>
            <tr>
              <td>
                <code>i64(x)</code> / <code>f64(x)</code>
              </td>
              <td>cast</td>
              <td>
                The only <b>explicit</b> numeric conversions. (Mixed i64/f64
                arithmetic promotes to f64; assignment, arguments, and returns
                never convert implicitly.)
              </td>
            </tr>
            <tr>
              <td>
                <code>some/none/ok/err</code>
              </td>
              <td>see Option &amp; Result</td>
              <td>Constructors for the built-in generic containers.</td>
            </tr>
            <tr>
              <td>
                <code>isSome/isNone/isOk/isErr</code>
              </td>
              <td>container → bool</td>
              <td>Borrows the container; safe to call repeatedly.</td>
            </tr>
            <tr>
              <td>
                <code>unwrapOr(c, fallback)</code>
              </td>
              <td>container, payload → payload</td>
              <td>
                Consumes <b>both</b> arguments.
              </td>
            </tr>
            <tr>
              <td>
                <code>send/recv/dup</code>
              </td>
              <td>chan ⇄ value</td>
              <td>Channel operations (see Concurrency).</td>
            </tr>
            <tr>
              <td>
                <code>join(t)</code>
              </td>
              <td>task → void</td>
              <td>Waits for a spawned task; consumes the handle.</td>
            </tr>
            <tr>
              <td>
                <code>drop(x)</code>
              </td>
              <td>owned value → void</td>
              <td>
                Deterministic destruction point; using <code>x</code> afterwards
                is an error.
              </td>
            </tr>
          </table>
          <p>
            Remember: output is the <code>say</code> statement, not a function —{" "}
            <code>say expr;</code>
          </p>
          <CodeCard
            title="builtins.kr"
            code={
              'say sha256("abc");\nsay len("Krypton");\nsay abs(-9);\nsay min(4, 2);\nsay max(4, 2);'
            }
            output={
              "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad\n7\n9\n2\n4"
            }
          />
        </section>
        <section className="doc-sec" id="cli">
          <h2>CLI commands</h2>
          <p>
            The binary is <code>krypton</code> (or <code>node dist/cli.js</code>{" "}
            from a checkout). Files may use <code>.kr</code>,{" "}
            <code>.krypt</code>, or legacy <code>.cbs</code> extensions:
          </p>
          <table>
            <tr>
              <th>Command</th>
              <th>What it does</th>
            </tr>
            <tr>
              <td>
                <code>check &lt;file&gt;</code>
              </td>
              <td>Parse, type-check, and ownership-check.</td>
            </tr>
            <tr>
              <td>
                <code>run &lt;file&gt;</code>
              </td>
              <td>
                Run with the development interpreter (spawned tasks are
                scheduled cooperatively; deadlocks are KRY5005).
              </td>
            </tr>
            <tr>
              <td>
                <code>
                  build &lt;file&gt; [-o out] [--backend llvm|c|cranelift]
                  [--opt debug|release] [--runtime minimal|standard]
                  [--capabilities io,hash]
                </code>
              </td>
              <td>
                Build a native executable. Defaults: LLVM via Clang, debug opt,
                standard profile. Cranelift exits KRY9001; concurrency on LLVM
                exits KRY3102; missing clang/cc exits KRY9002 with guidance.
              </td>
            </tr>
            <tr>
              <td>
                <code>emit-llvm &lt;file&gt;</code>
              </td>
              <td>
                Write LLVM IR (<code>&lt;file&gt;.ll</code>).
              </td>
            </tr>
            <tr>
              <td>
                <code>emit-c &lt;file&gt;</code>
              </td>
              <td>
                Write generated C11 source (<code>&lt;file&gt;.c</code>).
              </td>
            </tr>
            <tr>
              <td>
                <code>emit-kir &lt;file&gt; [--opt debug|release]</code>
              </td>
              <td>
                Write the verified KIR. Release applies constant folding/CSE/DCE
                — a great way to look under the hood.
              </td>
            </tr>
            <tr>
              <td>
                <code>emit-cranelift &lt;file&gt;</code>
              </td>
              <td>
                Write the Cranelift plan document (protocol v1; codegen not yet
                available).
              </td>
            </tr>
            <tr>
              <td>
                <code>test &lt;file&gt;</code>
              </td>
              <td>
                Run <code>test_*</code> functions defined in a file.
              </td>
            </tr>
            <tr>
              <td>
                <code>fmt &lt;file&gt;</code> · <code>lint &lt;file&gt;</code>
              </td>
              <td>Format in place; check plus warnings (unused variables).</td>
            </tr>
            <tr>
              <td>
                <code>new &lt;dir&gt;</code> · <code>init [dir]</code>
              </td>
              <td>Scaffold / initialise a project.</td>
            </tr>
            <tr>
              <td>
                <code>add/remove/update/audit</code>
              </td>
              <td>
                Local-path dependency management (<code>krypton.toml</code> +
                lockfile).
              </td>
            </tr>
            <tr>
              <td>
                <code>lsp</code>
              </td>
              <td>
                Language server on stdio (diagnostics, hover, document symbols).
              </td>
            </tr>
            <tr>
              <td>
                <code>version</code> · <code>help</code>
              </td>
              <td>Print version / usage.</td>
            </tr>
          </table>
        </section>
        <section className="doc-sec" id="backends">
          <h2>Backends &amp; runtime profiles</h2>
          <p>
            Both native backends generate code from <b>verified KIR</b> (the
            typed CFG IR in <code>src/kir.ts</code>), never directly from the
            AST — and the KRY0002 gate refuses to compile unverified IR:
          </p>
          <table>
            <tr>
              <th>Backend</th>
              <th>Output</th>
              <th>Needs</th>
              <th>Notes</th>
            </tr>
            <tr>
              <td>
                <code>c</code>
              </td>
              <td>Self-contained C11 → native via gcc/cc/clang</td>
              <td>Any C11 compiler</td>
              <td>
                Concurrency supported. String/min/max/abs helpers emitted
                inline; SHA-256 declared and implemented in{" "}
                <code>runtime/krypton_runtime.c</code>.
              </td>
            </tr>
            <tr>
              <td>
                <code>llvm</code> (default)
              </td>
              <td>Opaque-pointer LLVM IR → native via Clang 17+</td>
              <td>Clang</td>
              <td>
                String/drop/range helpers emitted in-module. Concurrency
                rejected (KRY3102). Verified natively in CI.
              </td>
            </tr>
            <tr>
              <td>
                <code>cranelift</code>
              </td>
              <td>Plan document only</td>
              <td>—</td>
              <td>
                Protocol v1 frozen; Rust codegen helper is a scaffold (KRY9001).
              </td>
            </tr>
          </table>
          <h3>Runtime profiles</h3>
          <ul>
            <li>
              <b>
                <code>standard</code>
              </b>{" "}
              (default): links <code>runtime/krypton_runtime.c</code> — provides
              SHA-256 (<code>kr_sha256_hex</code>, plus the pointer-form{" "}
              <code>kr_sha256_hex_p</code> the LLVM backend calls across the ABI
              boundary).
            </li>
            <li>
              <b>
                <code>minimal</code>
              </b>
              : no runtime objects linked; everything is emitted inline (still
              needs libc for malloc/printf/etc. via the C/LLVM toolchain).
            </li>
          </ul>
          <p>
            The <code>kr_string</code> runtime layout —{" "}
            <code>
              {"{"} const char *ptr; size_t len; int owned; {"}"}
            </code>{" "}
            — is shared by the C runtime and both backends, which is why
            generated C and LLVM IR link against the same runtime file.
          </p>
        </section>
        <section className="doc-sec" id="errors">
          <h2>Errors</h2>
          <p>
            Every diagnostic carries a stable <code>KRYxxxx</code> code and a
            source location (<code>file:line:col</code>). The full catalogue
            lives in{" "}
            <a
              href="https://github.com/Obiorachibuike/Krypyton/blob/main/ERROR-CODES.md"
              target="_blank"
              rel="noopener"
            >
              ERROR-CODES.md
            </a>{" "}
            in the repository; the ones you'll meet first:
          </p>
          <table>
            <tr>
              <th>Code</th>
              <th>Meaning</th>
            </tr>
            <tr>
              <td>
                <code>KRY1004</code>
              </td>
              <td>Source file is not valid UTF-8.</td>
            </tr>
            <tr>
              <td>
                <code>KRY0002</code>
              </td>
              <td>
                KIR verification failed — code generation refused (internal
                error; please report).
              </td>
            </tr>
            <tr>
              <td>
                <code>KRY3002</code> / <code>KRY3004</code>
              </td>
              <td>
                Type mismatches (including using <code>number</code> where a
                concrete type is required, or an un-inferable{" "}
                <code>none()</code>).
              </td>
            </tr>
            <tr>
              <td>
                <code>KRY3017</code>
              </td>
              <td>
                <code>task</code> used as a declarable type name.
              </td>
            </tr>
            <tr>
              <td>
                <code>KRY3029</code>
              </td>
              <td>
                Channel element type must be <code>i64</code>, <code>f64</code>,
                or <code>bool</code>.
              </td>
            </tr>
            <tr>
              <td>
                <code>KRY3102</code>
              </td>
              <td>
                Concurrency on the LLVM backend (use <code>--backend c</code>).
              </td>
            </tr>
            <tr>
              <td>
                <code>KRY4001</code>
              </td>
              <td>Use of a moved value.</td>
            </tr>
            <tr>
              <td>
                <code>KRY4012</code> / <code>KRY4013</code>
              </td>
              <td>
                Reference-typed struct field / writing a string element (strings
                are immutable).
              </td>
            </tr>
            <tr>
              <td>
                <code>KRY4015</code>
              </td>
              <td>
                Use after <code>drop</code> (or double drop).
              </td>
            </tr>
            <tr>
              <td>
                <code>KRY4016</code>
              </td>
              <td>Refined-integer literal outside its range (compile time).</td>
            </tr>
            <tr>
              <td>
                <code>KRY5001</code> / <code>KRY5005</code> /{" "}
                <code>KRY5006</code> / <code>KRY5007</code> /{" "}
                <code>KRY5008</code>
              </td>
              <td>
                Interpreter runtime errors: division by zero, deadlock, array
                index out of bounds, slice out of bounds, refined value out of
                range. Native builds abort with a diagnostic instead.
              </td>
            </tr>
            <tr>
              <td>
                <code>KRY6001</code> / <code>KRY6002</code> /{" "}
                <code>KRY6003</code>
              </td>
              <td>
                Missing capability in <code>needs</code> / capability not
                granted by <code>--capabilities</code> / unknown capability
                name.
              </td>
            </tr>
            <tr>
              <td>
                <code>KRY9001</code> / <code>KRY9002</code>
              </td>
              <td>
                Cranelift codegen unavailable / missing clang or cc toolchain.
              </td>
            </tr>
          </table>
        </section>
        <section className="doc-sec" id="limitations">
          <h2>Limitations &amp; roadmap</h2>
          <p>
            Krypton is honest about what it is today: a working, CI-verified
            vertical slice (260 tests), not yet a production language.
            Documented limitations include:
          </p>
          <ul>
            <li>
              <b>
                No closures, traits, iterators, or <code>for</code> loops
              </b>{" "}
              yet; functions are named-only.
            </li>
            <li>
              <b>Fixed-size arrays only</b> — no dynamic collections (
              <code>Vec</code>/<code>Map</code>), no string channels.
            </li>
            <li>
              <b>Destruction is mostly exact:</b> runtime drop flags destroy
              conditionally consumed values exactly once on every path;
              channels/spawn packs aren't freed natively yet, and transient
              temporaries nested in expressions aren't fully destroyed
              natively.
            </li>
            <li>
              <b>Borrowing is narrower than Rust's:</b> no reference struct
              fields, no captured borrows, no lifetimes.
            </li>
            <li>
              <b>LLVM backend:</b> concurrency rejected (KRY3102); native
              verification in CI on Ubuntu + Clang (macOS/Windows matrix
              planned).
            </li>
            <li>
              <b>Cranelift:</b> protocol + scaffold only, no machine code yet.
            </li>
            <li>
              <b>Packages:</b> local paths only — no registry, version solving,
              or publishing.
            </li>
            <li>
              No FFI/<code>unsafe</code>, WebAssembly, or embedded targets
              implemented yet (designed in the repo docs).
            </li>
            <li>
              Known engine divergences (division-by-zero behaviour,{" "}
              <code>INT64_MIN / -1</code>, float printing precision) are
              documented in IMPLEMENTATION-STATUS.md — never papered over.
            </li>
          </ul>
          <p>
            Recently done (Stage 6a): runtime drop flags + release
            optimisation through KIR. Planned next, in order: dynamic
            collections + string channels → closures/iterators → stdlib
            modules behind <code>needs</code> → WebAssembly target. Track
            progress in the repo's{" "}
            <a
              href="https://github.com/Obiorachibuike/Krypyton/blob/main/ROADMAP.md"
              target="_blank"
              rel="noopener"
            >
              ROADMAP.md
            </a>{" "}
            and{" "}
            <a
              href="https://github.com/Obiorachibuike/Krypyton/blob/main/IMPLEMENTATION-STATUS.md"
              target="_blank"
              rel="noopener"
            >
              IMPLEMENTATION-STATUS.md
            </a>
            .
          </p>
          <div className="prevnext">
            <Link to="/">
              <span>← Back</span>Landing page
            </Link>
            <a href="#getting-started">
              <span>Start again</span>Getting started ↑
            </a>
          </div>
        </section>
      </main>
    </div>
  );
}
