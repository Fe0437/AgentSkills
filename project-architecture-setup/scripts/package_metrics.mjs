// Measures each package's stability and abstractness from its source, using the Clean Architecture formulas.

/** Remove comments and text, so a word in either is not read as code. */
export function stripCommentsAndText(source) {
  return source.replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*|R"\(([\s\S]*?)\)"|"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'/g, " ");
}

/** The module a unit belongs to, and the modules it imports. A partition is part of its module. */
export function readModuleUnit(source) {
  const code = stripCommentsAndText(source);
  const unit = code.match(/^\s*(?:export\s+)?module\s+([\w.]+)(?::\w+)?\s*;/m);
  const imports = [...code.matchAll(/^\s*(?:export\s+)?import\s+([\w.]+)\s*;/gm)].map((match) => match[1]);
  return { module: unit?.[1] ?? null, imports };
}

/** The project headers a file includes by quoted name; a package without modules is used this way. */
export function readQuotedIncludes(source) {
  return [...source.matchAll(/^\s*#\s*include\s+"([^"]+)"/gm)].map((match) => match[1]);
}

/**
 * The types that only name something: a wrap of a name's hash or a wrap of text.
 *
 * A hash wrap is found from the code that makes it: `NamedIdentity<X>`, `X{.Value = NameHash(...)}`, a
 * function returning `X` that is nothing but that hash, or a constructor of `X` whose only member initializer is
 * that hash. A text wrap is a type whose only field is
 * text called `Value`. A counter such as `DocumentId` or a revision is not one: it holds a value of its own.
 */
export function findIdentities(sources) {
  const hash = String.raw`(?:[\w:]*::)?Name(?:Hash|Identity)\(`;
  const makers = [
    /\bNamedIdentity<\s*(?:[\w:]*::)?(\w+)\s*>/g,
    new RegExp(String.raw`\b(?!return\b)(\w+)\s*\{\s*\.Value\s*=\s*` + hash, "g"),
    new RegExp(String.raw`\b(\w+)\s+\w+\([^)]*\)[^{;]*\{\s*return\s*\{\s*\.Value\s*=\s*` + hash, "g"),
    new RegExp(String.raw`\b(\w+)\s*\([^)]*\)\s*:\s*\w+\s*\{\s*` + hash + String.raw`[^)]*\)\s*\}\s*\{`, "g"),
    /\b(?:struct|class)\s+(\w+)\s*\{\s*std::string(?:_view)?\s+Value\s*\{\s*\}\s*;\s*(?:friend[^;{}]*;\s*)*\}/g
  ];
  const identities = new Set(["NamedIdentity"]);
  for (const source of sources) {
    const code = stripCommentsAndText(source);
    for (const maker of makers) {
      for (const match of code.matchAll(maker)) identities.add(match[1]);
    }
  }
  return identities;
}

/** The C++ types a value primitive's fields may have besides other value primitives: numbers and bool. */
const builtInPrimitives = new Set([
  "bool", "char", "int", "unsigned", "float", "double", "std::size_t", "std::ptrdiff_t",
  "std::int8_t", "std::int16_t", "std::int32_t", "std::int64_t",
  "std::uint8_t", "std::uint16_t", "std::uint32_t", "std::uint64_t"
]);

/** The most fields a value primitive may have. */
const mostPrimitiveFields = 4;

/** The standard checks that a template parameter is a number, as a constraint or in a requires clause. */
const numberChecks = String.raw`std::(?:integral|signed_integral|unsigned_integral|floating_point|is_arithmetic_v|is_integral_v|is_floating_point_v)`;

/**
 * The parameters of a template header that are numbers, and why any other one is not.
 *
 * A parameter is a number when the header requires it: either it is declared with a standard number
 * concept, as in `std::integral Count`, or a requires clause made only of such checks joined by `&&`
 * names it, as in `requires std::is_arithmetic_v<Size>`. Any other parameter could be any type.
 */
function numberParameters(header) {
  const numbers = new Set();
  const problems = [];
  const [, list = "", clause = ""] = header.match(/^template\s*<([\s\S]*?)>\s*(?:requires\s+([\s\S]*))?$/) ?? [];
  const terms = clause.trim() === "" ? [] : clause.replace(/[()]/g, " ").split("&&").map((term) => term.trim());
  for (const term of terms) {
    const checked = term.match(new RegExp(String.raw`^${numberChecks}\s*<\s*(\w+)\s*>$`));
    if (checked) numbers.add(checked[1]);
    else problems.push(`requires more than numbers: "${term}"`);
  }
  for (const parameter of list.split(",").map((part) => part.replace(/=.*$/s, "").trim()).filter(Boolean)) {
    const declared = parameter.match(new RegExp(String.raw`^(?:(${numberChecks})|typename|class)\s+(\w+)$`));
    if (!declared) problems.push(`has a template parameter that is not a type: "${parameter}"`);
    else if (declared[1]) numbers.add(declared[2]);
    else if (!numbers.has(declared[2])) problems.push(`has a template parameter ${declared[2]} that need not be a number`);
  }
  return { numbers, problems };
}

/**
 * The value primitives the sources declare, and why any marked one is not one.
 *
 * A value primitive is a type its author has promised to use like a number, such as a coordinate,
 * a region or a revision: it is never extended, so depending on it is like depending on `double`.
 * Its author marks it with `{primitive}` in its comment, and it must be what a number is: a struct
 * whose only members are public fields, at most four, each a number, a bool or another value
 * primitive, and defaulted comparisons. It may be a template whose parameters are required to be numbers,
 * such as a rectangle of any number type. A struct that may gain a field or a function is a class,
 * however small it is today, and is not marked. An unmarked struct is always a class.
 */
export function findValuePrimitives(sources) {
  const marked = new Map();
  const errors = [];
  for (const source of sources) {
    const comment =
      /\/\*\*(?:(?!\*\/)[\s\S])*?\{primitive\}(?:(?!\*\/)[\s\S])*?\*\/\s*(template\s*<[^{};]*?)?\s*(struct|class)\s+(\w+)\s*\{/g;
    let match;
    while ((match = comment.exec(source)) !== null) {
      const name = match[3];
      let depth = 1;
      let index = comment.lastIndex;
      while (index < source.length && depth > 0) {
        if (source[index] === "{") depth += 1;
        if (source[index] === "}") depth -= 1;
        index += 1;
      }
      const body = stripCommentsAndText(source.slice(comment.lastIndex, index - 1));
      const fields = [];
      const { numbers, problems } = numberParameters(stripCommentsAndText(match[1] ?? "template <>").trim());
      if (match[2] === "class") problems.push("is a class, so its members are not public fields");
      for (const statement of body.split(";").map((part) => part.replace(/\s+/g, " ").trim()).filter(Boolean)) {
        if (/^friend constexpr (?:bool|auto) operator(?:==|<=>) ?\([^)]*\) = default$/.test(statement)) continue;
        const field = statement.match(/^([\w:]+(?:<[\w:, ]*>)?) (\w+) ?(?:\{[^{}]*\})?$/);
        // A field of a number parameter is checked as the number it is required to be.
        if (field) fields.push(numbers.has(field[1]) ? "double" : field[1]);
        else problems.push(`declares more than fields and defaulted comparisons: "${statement}"`);
      }
      if (fields.length === 0) problems.push("has no field");
      if (fields.length > mostPrimitiveFields) problems.push(`has ${fields.length} fields, more than ${mostPrimitiveFields}`);
      marked.set(name, { fields, problems });
    }
  }
  // A field may be another value primitive, given number arguments when it is a template.
  const primitives = new Set();
  const isPrimitive = (type) => {
    const [, base, list] = type.match(/^([\w:]+)(?:<(.*)>)?$/) ?? [];
    const named = base !== undefined && (builtInPrimitives.has(base) || primitives.has(base.split("::").pop()));
    return named && (list === undefined || list.split(",").every((argument) => builtInPrimitives.has(argument.trim())));
  };
  // Keep what is proven until nothing changes.
  let changed = true;
  while (changed) {
    changed = false;
    for (const [name, { fields, problems }] of marked) {
      const proven = fields.every(isPrimitive);
      if (!primitives.has(name) && problems.length === 0 && proven) {
        primitives.add(name);
        changed = true;
      }
    }
  }
  for (const [name, { fields, problems }] of marked) {
    for (const problem of problems) errors.push(`${name} is marked {primitive} but ${problem}`);
    const unproven = fields.filter((type) => !isPrimitive(type));
    for (const type of unproven) errors.push(`${name} is marked {primitive} but has a field of ${type}, which is not one`);
  }
  return { primitives, errors };
}

/**
 * How many classes a unit declares, and how many of them are abstract.
 *
 * A class is a class, a struct or a concept. Abstract ones are a concept, a class with a pure virtual
 * method, and a C table of function pointers, which is how an interface looks across a C boundary. A name in `identities`, such as `NodeId` or `ToolId`, or a value
 * primitive, such as `TileCoordinate`, is not counted at all: it is neither a contract nor concrete
 * behaviour. Nested classes count as part of the class around them.
 */
export function countClasses(source, identities = new Set()) {
  const code = stripCommentsAndText(source);
  let classes = 0;
  let abstract = 0;
  for (const _ of code.matchAll(/\bconcept\s+\w+\s*=/g)) {
    classes += 1;
    abstract += 1;
  }
  const opening = /(?<!\benum\s+|[<,(]\s*)\b(?:class|struct)\s+(\w+)[^;{}=]*\{/g;
  let match;
  while ((match = opening.exec(code)) !== null) {
    const bodyStart = opening.lastIndex;
    let depth = 1;
    let index = bodyStart;
    while (index < code.length && depth > 0) {
      if (code[index] === "{") depth += 1;
      if (code[index] === "}") depth -= 1;
      index += 1;
    }
    if (!identities.has(match[1])) {
      classes += 1;
      const body = code.slice(bodyStart, index);
      if (/\bvirtual\b[^;{}]*=\s*0\s*;/.test(body) || /\(\s*(?:\w+\s+)?\*\s*\w+\s*\)\s*\(/.test(body)) abstract += 1;
    }
    opening.lastIndex = index;
  }
  return { classes, abstract };
}

/**
 * Fan-in, fan-out, instability, abstractness and distance from the main sequence of each package.
 *
 * I = fanOut / (fanIn + fanOut), A = abstract / classes, D = |A + I - 1|. A package nothing uses and
 * that uses nothing has I = 0. One with no classes, such as only identities or functions, has no A,
 * so its A and D are null and it is judged on stability alone.
 * {param packages} Each package: `{ id, dependsOn, external, classes, abstract }`. `external` is how many
 * modules from outside the project it imports, the standard library aside; each is one more outgoing dependency.
 */
export function measurePackages(packages) {
  const fanIn = new Map(packages.map((item) => [item.id, 0]));
  for (const item of packages) {
    for (const dependency of item.dependsOn) fanIn.set(dependency, fanIn.get(dependency) + 1);
  }
  return packages.map((item) => {
    const fanOut = item.dependsOn.length + (item.external ?? 0);
    const incoming = fanIn.get(item.id);
    const instability = incoming + fanOut === 0 ? 0 : fanOut / (incoming + fanOut);
    const abstractness = item.classes === 0 ? null : item.abstract / item.classes;
    return {
      ...item,
      fanIn: incoming,
      fanOut,
      instability,
      abstractness,
      distance: abstractness === null ? null : Math.abs(abstractness + instability - 1)
    };
  });
}

/**
 * How much less stable than its user a package may be before the dependency counts. One import more or
 * less moves a package's instability by about this much, so a smaller gap says nothing about direction.
 */
export const stabilityTolerance = 0.1;

/**
 * Each dependency on a package more than {@link stabilityTolerance} less stable than the package using
 * it, as `from -> to`.
 */
export function findStabilityViolations(measured) {
  const byId = new Map(measured.map((item) => [item.id, item]));
  return measured
    .flatMap((item) =>
      item.dependsOn
        .filter((dependency) => byId.get(dependency).instability > item.instability + stabilityTolerance)
        .map((dependency) => `${item.id} -> ${dependency}`)
    )
    .sort();
}

/** How close to a corner of the I/A graph a package may be, as the straight-line distance to it. */
export const zoneRadius = 0.25;

/**
 * The packages too close to a corner of the I/A graph.
 *
 * Near (0,0), the zone of pain, a package is concrete and much relied on, so it is hard to change.
 * Near (1,1), the zone of uselessness, it is abstract and nothing relies on it.
 */
export function findZonePackages(measured) {
  const near = (cornerI, cornerA) =>
    measured
      .filter(
        (item) =>
          item.abstractness !== null && Math.hypot(item.instability - cornerI, item.abstractness - cornerA) < zoneRadius
      )
      .map((item) => item.id)
      .sort();
  return { zoneOfPain: near(0, 0), zoneOfUselessness: near(1, 1) };
}

/** The mean distance from the main sequence of the packages in each ring, to three decimals. */
export function meanDistanceByRing(measured, ringOf) {
  const rings = {};
  for (const item of measured) {
    if (item.distance !== null) (rings[ringOf(item.id)] ??= []).push(item.distance);
  }
  return Object.fromEntries(
    Object.entries(rings)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([ring, distances]) => [
        ring,
        Number((distances.reduce((sum, value) => sum + value, 0) / distances.length).toFixed(3))
      ])
  );
}

/** How far a ring's mean distance may rise before it fails: one package moving a little must not. */
export const distanceTolerance = 0.02;

/**
 * What got worse, or went stale, against the recorded baseline; empty when nothing did.
 *
 * Whatever is gone must leave the baseline too, so a fixed problem cannot come back unnoticed.
 */
export function compareToBaseline(current, baseline) {
  const failures = [];
  const compareList = (key, describeNew) => {
    for (const entry of current[key]) {
      if (!baseline[key].includes(entry)) failures.push(`${describeNew}: ${entry}`);
    }
    for (const entry of baseline[key]) {
      if (!current[key].includes(entry)) failures.push(`no longer found, so remove it from the baseline: ${entry}`);
    }
  };
  compareList("stabilityViolations", "new dependency on a less stable package");
  compareList("zoneOfPain", "new package in the zone of pain, near (0,0)");
  compareList("zoneOfUselessness", "new package in the zone of uselessness, near (1,1)");
  for (const [ring, distance] of Object.entries(current.meanDistanceByRing)) {
    const recorded = baseline.meanDistanceByRing[ring];
    if (recorded === undefined || distance > recorded + distanceTolerance) {
      failures.push(`ring ${ring}: mean distance ${distance} is worse than the recorded ${recorded}`);
    }
  }
  return failures;
}

/**
 * How many dependencies land on a package outside core that has too few abstractions to depend on.
 *
 * What many packages use should be a contract, and contracts belong in core. This is tracked, not
 * refused: a composition root must still name the concrete packages it assembles.
 */
export function countConcreteDependencies(measured, isCore) {
  const byId = new Map(measured.map((item) => [item.id, item]));
  return measured
    .flatMap((item) => item.dependsOn)
    .filter((id) => !isCore(id) && (byId.get(id).abstractness ?? 0) < zoneRadius).length;
}

/** The numbers whose trend is tracked; lower is better for all of them. */
export function summarize(metrics) {
  return {
    stabilityViolations: metrics.stabilityViolations.length,
    concreteDependencies: metrics.concreteDependencies,
    zoneOfPain: metrics.zoneOfPain.length,
    zoneOfUselessness: metrics.zoneOfUselessness.length,
    ...Object.fromEntries(Object.entries(metrics.meanDistanceByRing).map(([ring, mean]) => [`meanDistance.${ring}`, mean]))
  };
}

/** One `name: before -> after (better|worse)` line for each number that changed. */
export function describeTrend(before, after) {
  return Object.keys(after)
    .filter((name) => before[name] !== undefined && before[name] !== after[name])
    .map((name) => `${name}: ${before[name]} -> ${after[name]} (${after[name] < before[name] ? "better" : "worse"})`);
}
