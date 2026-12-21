import json
import pathlib
import sys

source = json.loads(pathlib.Path(sys.argv[1]).read_text())
definitions = source["definitions"]
methods = {
    "ClientRequest": {"initialize", "thread/start", "thread/resume", "turn/start", "turn/interrupt"},
    "ClientNotification": {"initialized"},
    "ServerRequest": {"item/commandExecution/requestApproval", "item/fileChange/requestApproval"},
    "ServerNotification": {
        "turn/completed", "turn/diff/updated", "error", "item/started", "item/completed",
        "item/commandExecution/outputDelta", "item/fileChange/outputDelta", "item/agentMessage/delta",
        "item/fileChange/patchUpdated", "serverRequest/resolved",
    },
}
for name, selected in methods.items():
    variants = definitions[name]["oneOf"]
    chosen = [v for v in variants if v["properties"]["method"]["enum"][0] in selected]
    assert len(chosen) == len(selected)
    definitions[name]["oneOf"] = chosen

schema = {"$schema": source["$schema"], "definitions": {}}


def include(path):
    target = schema["definitions"]
    node = definitions
    *parents, name = path.split("/")
    for parent in parents:
        target = target.setdefault(parent, {})
        node = node[parent]
    if name not in target:
        target[name] = node[name]
        visit(node[name])


def visit(value):
    if isinstance(value, dict):
        if "$ref" in value:
            include(value["$ref"].removeprefix("#/definitions/"))
        for item in value.values():
            visit(item)
    if isinstance(value, list):
        for item in value:
            visit(item)


for name in [
    *methods, "InitializeResponse", "CommandExecutionRequestApprovalResponse",
    "FileChangeRequestApprovalResponse", "v2/ThreadStartResponse", "v2/ThreadResumeResponse",
    "v2/TurnStartResponse", "v2/TurnInterruptResponse",
]:
    include(name)

print(json.dumps(schema, indent=2, sort_keys=True))
