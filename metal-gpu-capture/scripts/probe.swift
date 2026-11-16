// Queries a compiled compute pipeline on the default Metal device. Does not dispatch work.
import Foundation
import Metal

guard CommandLine.arguments.count == 3 else {
    fputs("usage: probe.swift LIBRARY.metallib FUNCTION\n", stderr)
    exit(1)
}
guard let device = MTLCreateSystemDefaultDevice() else { exit(77) }
do {
    let library = try device.makeLibrary(URL: URL(fileURLWithPath: CommandLine.arguments[1]))
    guard let function = library.makeFunction(name: CommandLine.arguments[2]) else {
        fputs("compute function not found\n", stderr)
        exit(1)
    }
    let pipeline = try device.makeComputePipelineState(function: function)
    let result: [String: Any] = [
        "device": device.name,
        "device_threadgroup_memory_bytes": device.maxThreadgroupMemoryLength,
        "pipeline_static_threadgroup_memory_bytes": pipeline.staticThreadgroupMemoryLength,
        "pipeline_max_threads": pipeline.maxTotalThreadsPerThreadgroup,
        "pipeline_simd_width": pipeline.threadExecutionWidth,
        "counter_sets": (device.counterSets ?? []).map { set in
            ["name": set.name, "counters": set.counters.map { $0.name }] as [String: Any]
        },
    ]
    let data = try JSONSerialization.data(withJSONObject: result, options: [.sortedKeys])
    print(String(decoding: data, as: UTF8.self))
} catch {
    fputs("Metal probe: \(error)\n", stderr)
    exit(1)
}
