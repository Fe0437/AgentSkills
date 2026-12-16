import assert from "node:assert/strict";
import test from "node:test";
import {
  compareToBaseline,
  countClasses,
  countConcreteDependencies,
  describeTrend,
  findIdentities,
  findValuePrimitives,
  findStabilityViolations,
  findZonePackages,
  meanDistanceByRing,
  measurePackages,
  readModuleUnit,
  readQuotedIncludes,
  summarize
} from "./package_metrics.mjs";

const item = (id, dependsOn, classes = 0, abstract = 0) => ({ id, dependsOn, classes, abstract });

test("a unit's module and imports ignore comments and text", () => {
  const unit = readModuleUnit(`
    // import flexible_drawing.commented;
    export module flexible_drawing.a:part;
    import flexible_drawing.b;
    export import flexible_drawing.c;
    import :other;
    const char *text{"\\nimport flexible_drawing.text;"};`);
  assert.deepEqual(unit, { module: "flexible_drawing.a", imports: ["flexible_drawing.b", "flexible_drawing.c"] });
});

test("only quoted includes name project headers", () => {
  assert.deepEqual(readQuotedIncludes('#include <vector>\n#include "byte_channels.hpp"\n  # include "a/b.h"\n'), [
    "byte_channels.hpp",
    "a/b.h"
  ]);
});

test("only a wrap of a name's hash or of text is an identity, and it is not counted", () => {
  const identities = findIdentities([
    "NamedIdentity<component::GraphProfileId> Name{};",
    "const auto target{TextureTargetId{.Value = core::component::NameHash(text)}};",
    "consteval NodeId NodeIdOf(const std::string_view name) { return {.Value = component::NameHash(name)}; }",
    "struct ToolId { std::string_view Value{}; friend constexpr bool operator==(ToolId, ToolId) = default; };",
    "class Name { consteval explicit Name(const std::string_view text) : _identity{NameIdentity(text)} {} };",
    "class Mixed { Mixed(int count) : _count{count}, _identity{NameIdentity(text)} {} };",
    "struct Note { std::string Value{}; int Count{}; };",
    "DocumentId next{.Value = _nextIdentity++};"
  ]);
  assert.deepEqual([...identities].sort(), ["GraphProfileId", "Name", "NamedIdentity", "NodeId", "TextureTargetId", "ToolId"]);
  const source = "struct NodeId { int Value; }; struct TileRevision { int Value; }; struct DocumentId { int Value; };";
  assert.deepEqual(countClasses(source, identities), { classes: 2, abstract: 0 });
});

test("only a marked struct of a few numbers is a value primitive, and it is not counted", () => {
  const { primitives, errors } = findValuePrimitives([
    `/** {brief} A tile. {primitive} */
     struct Coordinate { std::int32_t X{}; ///< across
       std::int32_t Y{}; friend constexpr bool operator==(Coordinate, Coordinate) = default; };
     /** {primitive} */ struct Region { grid::Coordinate Minimum{}; std::uint32_t Width{}; std::uint32_t Height{}; };
     /** {primitive} */ struct Sized { Coordinate At{}; [[nodiscard]] bool IsEmpty() const noexcept; };
     /** {primitive} */ struct Named { std::string Text{}; };
     /** {primitive} */ struct Wide { int A; int B; int C; int D; int E; };
     struct Plain { std::int32_t X{}; };`
  ]);
  assert.deepEqual([...primitives].sort(), ["Coordinate", "Region"]);
  assert.equal(errors.length, 3); // a function, a field that is not a number, too many fields
  const source = "struct Coordinate { int X; }; struct Region { int W; }; struct Plain { int X; };";
  assert.deepEqual(countClasses(source, primitives), { classes: 1, abstract: 0 });
});

test("a template whose parameters must be numbers can be a value primitive", () => {
  const { primitives, errors } = findValuePrimitives([
    `/** {primitive} */
     template <typename Position, typename Size = Position>
         requires std::is_arithmetic_v<Position> && std::is_arithmetic_v<Size>
     struct Rect { Position X{}; Position Y{}; Size Width{}; Size Height{};
       friend constexpr bool operator==(const Rect &, const Rect &) = default; };
     /** {primitive} */ template <std::integral Count> struct Run { Count Length{}; };
     /** {primitive} */ struct Area { Rect<double> Bounds{}; Rect<std::int32_t, std::uint32_t> Pixels{}; };
     /** {primitive} */ template <typename Any> struct Loose { Any Value{}; };
     /** {primitive} */ template <typename Text> requires std::same_as<Text, std::string> struct Said { Text Value{}; };
     /** {primitive} */ struct Odd { Rect<std::string> Bounds{}; };`
  ]);
  assert.deepEqual([...primitives].sort(), ["Area", "Rect", "Run"]);
  assert.equal(errors.length, 6); // Any and its field, the clause, Text and its field, and Rect of text
  const source = "template <typename P> struct Rect { P X; }; struct Plain { int X; };";
  assert.deepEqual(countClasses(source, primitives), { classes: 1, abstract: 0 });
});

test("a C table of function pointers is an interface", () => {
  const counted = countClasses("typedef struct table { int (*Open)(void); } table; typedef struct record { int Size; } record;");
  assert.deepEqual(counted, { classes: 2, abstract: 1 });
});

test("a package with no classes has no A, so no corner can claim it", () => {
  const measured = measurePackages([{ id: "ids", dependsOn: [], classes: 0, abstract: 0 }]);
  assert.deepEqual([measured[0].abstractness, measured[0].distance], [null, null]);
  assert.deepEqual(findZonePackages(measured), { zoneOfPain: [], zoneOfUselessness: [] });
});

test("a module from outside the project is one more outgoing dependency", () => {
  const [device] = measurePackages([{ id: "device", dependsOn: [], external: 1, classes: 1, abstract: 0 }]);
  assert.deepEqual([device.fanOut, device.instability], [1, 1]);
});

test("classes count structs and concepts; concepts and pure virtual classes are abstract", () => {
  const counted = countClasses(`
    template <class T> concept Runner = requires(T value) { value.Run(); };
    class IShape { public: virtual ~IShape() = default; virtual int Area() const = 0; };
    export struct Square : public Base<int> { struct Nested {}; virtual int Area() const { return 1; } };
    enum class Kind { One };
    class Declared;
    // class Commented {};
    template <class T, typename U = int> struct Holder { T Value; };`);
  assert.deepEqual(counted, { classes: 4, abstract: 2 });
});

test("the formulas match Clean Architecture", () => {
  const [app, stable, alone] = measurePackages([
    item("app", ["stable"], 2, 0),
    item("stable", [], 4, 1),
    item("alone", [])
  ]);
  assert.deepEqual([app.fanIn, app.fanOut, app.instability, app.abstractness, app.distance], [0, 1, 1, 0, 0]);
  assert.deepEqual([stable.fanIn, stable.fanOut, stable.instability, stable.abstractness], [1, 0, 0, 0.25]);
  assert.equal(stable.distance, 0.75);
  assert.deepEqual([alone.instability, alone.abstractness, alone.distance], [0, null, null]);
});

test("a package must depend only on packages more stable than itself", () => {
  // stable: I = 1/3, used by two packages and using one. unstable: I = 2/3, used by one and using two.
  const measured = measurePackages([
    item("first", ["stable"]),
    item("second", ["stable"]),
    item("stable", ["unstable"]),
    item("unstable", ["leaf", "other"]),
    item("leaf", []),
    item("other", [])
  ]);
  assert.deepEqual(findStabilityViolations(measured), ["stable -> unstable"]);
});

test("a package may depend on one at most a little less stable", () => {
  // user: I = 1/2, used by one and using one. near: I = 4/7, used by three and using four: 0.07 less stable.
  const measured = measurePackages([
    item("top", ["user"]),
    item("user", ["near"]),
    item("a", ["near"]),
    item("b", ["near"]),
    item("near", ["l1", "l2", "l3", "l4"]),
    item("l1", []),
    item("l2", []),
    item("l3", []),
    item("l4", [])
  ]);
  assert.deepEqual(findStabilityViolations(measured), []);
});

test("the mean distance is taken per ring", () => {
  const means = meanDistanceByRing(
    [
      { id: "a", distance: 0.5 },
      { id: "b", distance: 1 },
      { id: "c", distance: 0.25 }
    ],
    (id) => (id === "c" ? "outer" : "core")
  );
  assert.deepEqual(means, { core: 0.75, outer: 0.25 });
});

test("a package close to (0,0) or (1,1) is in a zone; one on the main sequence is not", () => {
  const zones = findZonePackages([
    { id: "pain", instability: 0.1, abstractness: 0.1 },
    { id: "painEdge", instability: 0.25, abstractness: 0 },
    { id: "useless", instability: 0.9, abstractness: 0.9 },
    { id: "balanced", instability: 0.5, abstractness: 0.5 }
  ]);
  assert.deepEqual(zones, { zoneOfPain: ["pain"], zoneOfUselessness: ["useless"] });
});

test("a dependency counts against quality only when it lands on a concrete package outside core", () => {
  const measured = measurePackages([
    item("app", ["contract", "concrete", "core"]),
    item("contract", [], 1, 1),
    item("concrete", [], 4, 0),
    item("core", [], 4, 0)
  ]);
  assert.equal(countConcreteDependencies(measured, (id) => id === "core"), 1);
});

test("the baseline rejects what got worse and what it no longer needs", () => {
  const baseline = {
    stabilityViolations: ["a -> b"],
    zoneOfPain: ["p"],
    zoneOfUselessness: [],
    meanDistanceByRing: { core: 0.5 }
  };
  assert.deepEqual(compareToBaseline(baseline, baseline), []);
  assert.deepEqual(compareToBaseline({ ...baseline, meanDistanceByRing: { core: 0.51 } }, baseline), []);
  const worse = compareToBaseline(
    {
      stabilityViolations: ["a -> b", "c -> d"],
      zoneOfPain: ["p", "q"],
      zoneOfUselessness: ["u"],
      meanDistanceByRing: { core: 0.6 }
    },
    baseline
  );
  assert.equal(worse.length, 4);
  assert.match(worse[0], /c -> d/);
  assert.match(worse[1], /zone of pain.*q/);
  assert.match(worse[2], /zone of uselessness.*u/);
  assert.match(worse[3], /ring core/);
  const fixed = compareToBaseline({ ...baseline, stabilityViolations: [], zoneOfPain: [] }, baseline);
  assert.match(fixed[0], /remove it from the baseline: a -> b/);
  assert.match(fixed[1], /remove it from the baseline: p/);
});

test("the trend says which numbers got better or worse", () => {
  const shared = { concreteDependencies: 3, zoneOfUselessness: [], meanDistanceByRing: { core: 0.5 } };
  const before = { ...shared, stabilityViolations: ["a", "b"], zoneOfPain: ["p"] };
  const after = { ...shared, stabilityViolations: ["a"], zoneOfPain: ["p", "q"] };
  assert.deepEqual(describeTrend(summarize(before), summarize(after)), [
    "stabilityViolations: 2 -> 1 (better)",
    "zoneOfPain: 1 -> 2 (worse)"
  ]);
});
