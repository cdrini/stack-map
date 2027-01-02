"""Derive the spec's cluster-workload edges from rendered Kubernetes manifests.

A VM's edges are hand-written because nothing declares them; a cluster's are
declared, just not anywhere the map can see. Under a namespace default-deny,
a workload can only reach what a NetworkPolicy names, and only a Gateway's
HTTPRoutes decide what reaches it — so the policies and routes *are* the edge
list, and keeping the map's by hand means keeping a second copy of them.

Input is a stream of rendered manifests, not a chart: `helm template`,
`kubectl get -o yaml` and `argocd app manifests` all produce one, which keeps
this out of the business of values files, subcharts and Go templates.

    helm template <release> <chart> -f values.yaml -f values-<cluster>.yaml \
      --namespace <ns> > rendered.yaml
    uv run python manifest_edges.py check rendered.yaml

`check` compares what the manifests allow against what the spec draws, in both
directions; `edges` prints the manifests' side as a spec fragment to paste.
Neither writes to the spec: an edge's *label* ("queries", "proxies to") is a
judgement about what a connection means, which a port number doesn't carry, so
the edges stay hand-written and this only says which ones are missing or stale.

Resolving the far end needs the spec: a policy names a host and a port, and
only the spec knows which of that host's containers answers on it. Hence
`ports:` on container entities — without one, a host resolves no further
than its VM.
"""

import argparse
import ipaddress
import re
import sys
from collections import defaultdict
from dataclasses import dataclass, field
from pathlib import Path

import yaml

from env import get_env

# Cilium label selectors carry a source prefix (`k8s:`, `any:`, `reserved:`)
# that Kubernetes' own selectors don't. Matching is on the bare key.
LABEL_SOURCE_RE = re.compile(r"^(k8s|any|reserved|unspec):")
NAMESPACE_LABEL = "io.kubernetes.pod.namespace"

# Envoy Gateway names a gateway's pods after the gateway, via these labels;
# the Deployment's own name has a hash suffix that changes with the spec.
GATEWAY_NAME_LABEL = "gateway.envoyproxy.io/owning-gateway-name"
GATEWAY_NS_LABEL = "gateway.envoyproxy.io/owning-gateway-namespace"

WORKLOAD_KINDS = ("Deployment", "StatefulSet", "DaemonSet")


def strip_source(labels: dict) -> dict:
    return {LABEL_SOURCE_RE.sub("", k): v for k, v in (labels or {}).items()}


@dataclass(frozen=True)
class Workload:
    """A pod-producing object, under the id shape the map gives it."""

    name: str
    namespace: str
    labels: dict

    @property
    def id(self) -> str:
        return f"{self.name}@{self.namespace}"


@dataclass(frozen=True)
class Target:
    """One end of an allowed connection, before the spec is consulted."""

    # Exactly one of these three says what was named.
    workload: str | None = None  # an in-cluster id, already resolved
    host: str | None = None  # a DNS name (toFQDNs)
    ip: str | None = None  # a literal address (toCIDR)
    # What it was named as, for the unresolved report.
    described: str = ""
    ports: tuple[int, ...] = ()


@dataclass
class Edge:
    source: str
    target: str
    ports: set = field(default_factory=set)
    # Every way the manifests described this edge, for the report.
    origins: set = field(default_factory=set)


def load_manifests(paths: list[Path]) -> list[dict]:
    """Every object in a rendered-manifest stream, in order."""
    docs = []
    for path in paths:
        text = sys.stdin.read() if str(path) == "-" else path.read_text()
        docs += [d for d in yaml.safe_load_all(text) if isinstance(d, dict)]
    return docs


def read_workloads(docs: list[dict]) -> list[Workload]:
    """Pod templates are what a policy selector actually matches, so the
    labels taken here are the template's, not the object's own."""
    return [
        Workload(
            name=doc["metadata"]["name"],
            namespace=doc["metadata"].get("namespace", ""),
            labels=doc["spec"]["template"]["metadata"].get("labels", {}),
        )
        for doc in docs
        if doc.get("kind") in WORKLOAD_KINDS and doc.get("spec", {}).get("template")
    ]


def match_workloads(
    workloads: list[Workload], selector: dict, namespace: str | None
) -> list[Workload]:
    """Workloads a `matchLabels` selector covers. An empty selector matches
    the whole namespace, which is how a default-deny is written."""
    labels = strip_source(selector)
    namespace = labels.pop(NAMESPACE_LABEL, namespace)
    return [
        w
        for w in workloads
        if (namespace is None or w.namespace == namespace)
        and all(w.labels.get(k) == v for k, v in labels.items())
    ]


def rule_ports(rule: dict) -> tuple[int, ...]:
    """Port numbers a Cilium rule allows. Named ports resolve against a pod
    spec this doesn't have, so they're dropped rather than guessed at."""
    ports = []
    for port_rule in rule.get("toPorts") or []:
        for port in port_rule.get("ports") or []:
            try:
                ports.append(int(port["port"]))
            except (KeyError, ValueError):
                continue
    return tuple(sorted(set(ports)))


def rule_targets(rule: dict, workloads: list[Workload]) -> list[Target]:
    """The far ends one ingress/egress rule names."""
    ports = rule_ports(rule)
    targets = []
    for fqdn in rule.get("toFQDNs") or []:
        # matchPattern is a glob over real hosts; it names no one host, so
        # it can only be reported, never resolved.
        name = fqdn.get("matchName")
        pattern = fqdn.get("matchPattern")
        targets.append(
            Target(host=name, described=name or pattern or "?", ports=ports)
        )
    for cidr in rule.get("toCIDR") or []:
        try:
            network = ipaddress.ip_network(cidr)
        except ValueError:
            continue
        # A wider block names a range of hosts, not a host.
        address = str(network.network_address) if network.num_addresses == 1 else None
        targets.append(Target(ip=address, described=str(cidr), ports=ports))
    for selector in (rule.get("toEndpoints") or []) + (rule.get("fromEndpoints") or []):
        labels = strip_source(selector.get("matchLabels") or {})
        namespace = labels.get(NAMESPACE_LABEL)
        matched = match_workloads(workloads, selector.get("matchLabels") or {}, None)
        described = gateway_name(labels) or namespace or "endpoints"
        if matched:
            targets += [
                Target(workload=w.id, described=w.id, ports=ports) for w in matched
            ]
        else:
            targets.append(Target(described=described, ports=ports))
    return targets


def gateway_name(labels: dict) -> str | None:
    """A gateway's id, for a selector that names one. Its pods are a
    Deployment like any other, but one whose name carries a hash, so the
    labels are the stable way to say which gateway a rule means."""
    name = labels.get(GATEWAY_NAME_LABEL)
    namespace = labels.get(GATEWAY_NS_LABEL) or labels.get(NAMESPACE_LABEL)
    return f"{name}@{namespace}" if name and namespace else None


def policy_edges(docs: list[dict], workloads: list[Workload]) -> list[tuple]:
    """(source id, Target) for every connection the network policies allow.

    An ingress rule is the same edge as an egress one, read from the other
    end, so both are emitted pointing the way the traffic flows.
    """
    pairs = []
    for doc in docs:
        if not str(doc.get("kind", "")).startswith("Cilium"):
            continue
        spec = doc.get("spec") or {}
        namespace = doc["metadata"].get("namespace")
        selected = match_workloads(
            workloads, (spec.get("endpointSelector") or {}).get("matchLabels") or {},
            namespace,
        )
        for rule in spec.get("egress") or []:
            for target in rule_targets(rule, workloads):
                pairs += [(w.id, target) for w in selected]
        for rule in spec.get("ingress") or []:
            for target in rule_targets(rule, workloads):
                # The rule's subject is the destination here.
                pairs += [
                    (target.workload or target.described, Target(
                        workload=w.id, described=w.id, ports=target.ports))
                    for w in selected
                ]
    return pairs


def route_edges(docs: list[dict], workloads: list[Workload]) -> list[tuple]:
    """(gateway id, Target) for every HTTPRoute, via the Services it backs on.

    A policy says a gateway *may* reach a workload; a route is what actually
    sends it there, so the two together are what the map draws.
    """
    services = {
        (d["metadata"].get("namespace", ""), d["metadata"]["name"]): d["spec"]
        for d in docs
        if d.get("kind") == "Service"
    }
    pairs = []
    for doc in docs:
        if doc.get("kind") != "HTTPRoute":
            continue
        namespace = doc["metadata"].get("namespace", "")
        spec = doc.get("spec") or {}
        gateways = [
            f"{ref['name']}@{ref.get('namespace', namespace)}"
            for ref in spec.get("parentRefs") or []
            if ref.get("kind", "Gateway") == "Gateway"
        ]
        backends = [
            ref
            for rule in spec.get("rules") or []
            for ref in rule.get("backendRefs") or []
            if ref.get("kind", "Service") == "Service"
        ]
        for ref in backends:
            service = services.get((ref.get("namespace", namespace), ref["name"]))
            if not service:
                continue
            matched = match_workloads(
                workloads, service.get("selector") or {},
                ref.get("namespace", namespace),
            )
            port = ref.get("port")
            ports = (int(port),) if port else ()
            for gateway in gateways:
                pairs += [
                    (gateway, Target(workload=w.id, described=w.id, ports=ports))
                    for w in matched
                ]
    return pairs


class Resolver:
    """Turns a host or address named in a manifest into a spec entity id."""

    def __init__(self, spec: dict, workloads: list[Workload] = ()):
        self.domain = (spec.get("config") or {}).get("domain", "")
        self.hosts = {
            entity["id"]
            for group in ("servers", "vms")
            for entity in spec.get(group) or []
        }
        self.by_ip = {
            entity["ip"]: entity["id"]
            for group in ("servers", "vms")
            for entity in spec.get(group) or []
            if entity.get("ip")
        }
        # (host, port) -> container, so a policy's port picks out which of a
        # VM's containers it actually reaches.
        self.by_port = {}
        # A workload the manifests define is on the map whether or not the
        # spec mentions it: the cluster's boxes come from a discovery query
        # (see `clusters:`), and a spec entry only annotates one.
        self.known = {w.id for w in workloads}
        for container in spec.get("containers") or []:
            self.known.add(container["id"])
            host = container["id"].split("@")[-1]
            for port in container.get("ports") or []:
                self.by_port[(host, int(port))] = container["id"]

    def host_id(self, host: str) -> str | None:
        """The VM or server a DNS name is, if the spec has it."""
        short = host.removesuffix("." + self.domain) if self.domain else host
        return short if short in self.hosts else None

    def resolve(self, target: Target) -> list[str]:
        """Every spec entity a target names. One rule can list several ports
        on one host, and on a VM those are usually different containers (a
        database and the pooler in front of it) — so this is a list, not a
        first match."""
        if target.workload:
            return [target.workload] if target.workload in self.known else []
        host = self.host_id(target.host) if target.host else self.by_ip.get(target.ip)
        if not host:
            return []
        matched = [
            self.by_port[(host, port)]
            for port in target.ports
            if (host, port) in self.by_port
        ]
        # No port of the spec's matched, so the VM is as close as this gets.
        return matched or [host]


def collect(pairs: list[tuple], resolver: Resolver) -> tuple[dict, list]:
    """Resolved edges keyed by (source, target), plus what didn't resolve."""
    edges: dict[tuple, Edge] = {}
    unresolved = []
    for source, target in pairs:
        resolved = resolver.resolve(target) if source in resolver.known else []
        if not resolved:
            unresolved.append((source, target))
            continue
        for target_id in resolved:
            # A policy routinely names the workload it is attached to (the
            # sentinel peers of a replica set); there is no edge to draw.
            if target_id == source:
                continue
            edge = edges.setdefault((source, target_id), Edge(source, target_id))
            # Only the ports that picked this entity out, so an edge's ports
            # describe the edge rather than the rule it came from.
            ports = {p for p in target.ports if resolver.by_port.get(
                (target_id.split("@")[-1], p)) == target_id}
            edge.ports |= ports or set(target.ports)
            edge.origins.add(target.described)
    return edges, unresolved


def spec_edges(spec: dict) -> set:
    """(source, target) for every edge the spec already draws."""
    return {
        (entity["id"], rel["to"])
        for group in ("servers", "vms", "containers", "externals")
        for entity in spec.get(group) or []
        for rel in entity.get("relationships") or []
    }


def read_spec(path: Path) -> dict:
    return yaml.safe_load(path.read_text()) or {}


def spec_path(args: argparse.Namespace) -> Path:
    if args.spec:
        return Path(args.spec)
    return get_env().STACKMAP_SPEC_PATH


def cmd_edges(args: argparse.Namespace) -> int:
    spec = read_spec(spec_path(args))
    docs = load_manifests(args.manifests)
    workloads = read_workloads(docs)
    resolver = Resolver(spec, workloads)
    edges, unresolved = collect(
        policy_edges(docs, workloads) + route_edges(docs, workloads), resolver
    )

    by_source = defaultdict(list)
    for edge in edges.values():
        by_source[edge.source].append(edge)
    print("# Generated by manifest_edges.py — labels are placeholders.")
    print("containers:")
    for source in sorted(by_source):
        print(f"  - id: {source}")
        print("    relationships:")
        for edge in sorted(by_source[source], key=lambda e: e.target):
            ports = ", ".join(str(p) for p in sorted(edge.ports))
            print(f"      - to: {edge.target}")
            print(f"        label: talks to{f'  # {ports}' if ports else ''}")
    _report_unresolved(unresolved, resolver)
    return 0


def _report_unresolved(unresolved: list, resolver: Resolver) -> None:
    """What the manifests allow that the map has no entity for. Grouped by
    the far end: these are nearly all one rule applied to every workload in
    the namespace, and listing them per workload buries the distinct ones."""
    sources = defaultdict(set)
    for source, target in unresolved:
        if source in resolver.known:
            sources[target.described].add(source)
    if not sources:
        return
    print("\n# Named by the manifests, but nothing in the spec is that:")
    for described in sorted(sources):
        count = len(sources[described])
        print(f"#   {described}  (from {count} workload{'s' if count > 1 else ''})")


def cmd_check(args: argparse.Namespace) -> int:
    path = spec_path(args)
    spec = read_spec(path)
    docs = load_manifests(args.manifests)
    workloads = read_workloads(docs)
    resolver = Resolver(spec, workloads)
    edges, unresolved = collect(
        policy_edges(docs, workloads) + route_edges(docs, workloads), resolver
    )
    drawn = spec_edges(spec)
    # An edge is only the manifests' business if they define its source: a
    # default-deny namespace lets a workload reach exactly what its own
    # chart allows, so a drawn edge out of one that no rule permits is
    # wrong. Edges out of anything else (a VM's haproxy into the gateway)
    # are declared somewhere this never sees.
    covered = {w.id for w in workloads}

    print(f"spec: {path}")
    print(f"manifests: {', '.join(str(p) for p in args.manifests)}\n")

    missing = sorted(set(edges) - drawn)
    stale = sorted({p for p in drawn if p[0] in covered} - set(edges))
    for pair in missing:
        ports = ", ".join(str(p) for p in sorted(edges[pair].ports))
        print(f"  MISSING  {pair[0]} -> {pair[1]}{f'  ({ports})' if ports else ''}")
    for pair in stale:
        print(f"  EXTRA    {pair[0]} -> {pair[1]}")
    print(
        f"\n{len(edges)} allowed: {len(missing)} missing from the spec, "
        f"{len(stale)} drawn that no rule allows"
    )
    _report_unresolved(unresolved, resolver)
    return 1 if missing or stale else 0


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    parser.add_argument(
        "--spec",
        help="path to stack.yaml; defaults to STACKMAP_SPEC_PATH (see env.py)",
    )
    subparsers = parser.add_subparsers(dest="command", required=True)

    edges = subparsers.add_parser(
        "edges", help="print the manifests' edges as a spec fragment"
    )
    edges.set_defaults(func=cmd_edges)

    check = subparsers.add_parser(
        "check", help="report where the spec and the manifests disagree"
    )
    check.set_defaults(func=cmd_check)

    for subparser in (edges, check):
        subparser.add_argument(
            "manifests",
            nargs="+",
            type=Path,
            help="rendered manifest files ('-' for stdin)",
        )

    args = parser.parse_args(argv)
    return args.func(args)


if __name__ == "__main__":
    raise SystemExit(main())
