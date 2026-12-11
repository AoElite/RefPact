//! Graphs of units or of slices: what the checks about cycles and chains share (SPEC 4.5 to
//! 4.9). A check gets a graph from [`crate::Scope::subject_graph`] or [`crate::Scope::unit_graph`].

use std::borrow::Cow;
use std::collections::VecDeque;
use std::sync::OnceLock;

use crate::index::FastSet;
use crate::model::{Fact, FactSet, What};
use crate::pattern::{Path, Pattern};
use crate::violation::Step;

/// An edge of a graph of nodes, with the first reference that makes it.
#[derive(Debug, Clone, Copy)]
pub struct Edge<'a> {
    /// The node that the edge leads to.
    pub to: usize,
    /// The position of the reference in the facts.
    pub fact: usize,
    /// The path of the reference that leads to the node.
    pub target: &'a Path,
}

/// An incoming edge of a graph of nodes: a node that refers to the queried node.
#[derive(Debug, Clone, Copy)]
pub struct IncomingEdge<'a> {
    /// The node that the edge leaves.
    pub from: usize,
    /// The position of the reference in the facts.
    pub fact: usize,
    /// The path of the reference that leads to the queried node.
    pub target: &'a Path,
}

/// Valid slices, from [`crate::Setup::slices`].
#[derive(Debug, Clone)]
pub struct Slices {
    entries: Vec<SliceEntry>,
}

/// The valid patterns of one entry of the slices of a rule.
#[derive(Debug, Clone)]
pub(crate) struct SliceEntry {
    pub(crate) patterns: Vec<Pattern>,
    /// The path of the node of a named slice: its name. `None`: the entry is a slice
    /// pattern, and the path of a node is the prefix that the pattern matches.
    pub(crate) path: Option<Path>,
}

impl Slices {
    pub(crate) fn new(entries: Vec<SliceEntry>) -> Slices {
        Slices { entries }
    }

    /// The slice of a unit, as the path of its node (SPEC 4.5): the shortest prefix of the
    /// path of the unit that a slice pattern matches exactly, or the name of the named slice
    /// that has the pattern. The first entry with such a pattern decides. `None`: the unit
    /// is in no slice.
    pub fn of<'a>(&'a self, unit: &'a [String]) -> Option<&'a [String]> {
        (1..=unit.len()).find_map(|length| {
            let prefix = &unit[..length];
            self.entries
                .iter()
                .find(|entry| entry.patterns.iter().any(|pattern| pattern.matches(prefix)))
                .map(|entry| entry.path.as_deref().unwrap_or(prefix))
        })
    }
}

/// Whether a slice pattern matches a prefix of `unit` exactly.
pub(crate) fn has_slice(unit: &[String], pattern: &Pattern) -> bool {
    (1..=unit.len()).any(|length| pattern.matches(&unit[..length]))
}

/// The path of the node that a unit belongs to.
pub(crate) fn node_path<'a>(
    unit: &'a [String],
    slices: Option<&'a Slices>,
) -> Option<&'a [String]> {
    match slices {
        None => Some(unit),
        Some(slices) => slices.of(unit),
    }
}

/// The paths of the nodes, in the order of the first unit that belongs to each.
pub(crate) fn nodes(facts: &FactSet, selected: &[bool], slices: Option<&Slices>) -> Vec<Path> {
    let mut nodes: Vec<Path> = Vec::new();
    let mut known: FastSet<&[String]> = FastSet::default();
    for (unit, _) in facts
        .units
        .iter()
        .zip(selected)
        .filter(|(_, &selected)| selected)
    {
        if let Some(path) = node_path(unit, slices) {
            if known.insert(path) {
                nodes.push(path.to_vec());
            }
        }
    }
    nodes
}

/// Nodes with a path each, and the edges between them. A node is given by its number.
#[derive(Debug, Clone)]
pub struct Graph<'a> {
    facts: &'a FactSet,
    nodes: Cow<'a, [Path]>,
    edges: Vec<Vec<Edge<'a>>>,
    /// Reverse adjacency list, built lazily on the first call to [`Graph::incoming`].
    incoming: OnceLock<Vec<Vec<IncomingEdge<'a>>>>,
}

/// Nodes that reach each other, with one of their cycles. See [`Graph::tangles`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Tangle {
    /// The nodes of the tangle, in ascending order.
    pub members: Vec<usize>,
    /// A shortest cycle through the first member: each step is a node and the number of the
    /// edge of that node that the cycle takes.
    pub cycle: Vec<(usize, usize)>,
}

/// A shortest chain of edges from a node to an end. See [`Search::chain`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Chain {
    /// Each step is a node and the number of the edge of that node that the chain takes.
    /// Empty: the start is an end.
    pub steps: Vec<(usize, usize)>,
    /// The end that the chain leads to.
    pub end: usize,
}

impl<'a> Graph<'a> {
    /// A graph from the paths of its nodes and, for each node, its edges: see
    /// [`crate::Scope::edges`].
    ///
    /// # Panics
    ///
    /// When the number of nodes is not the number of lists of edges.
    pub fn new(
        facts: &'a FactSet,
        nodes: impl Into<Cow<'a, [Path]>>,
        edges: Vec<Vec<Edge<'a>>>,
    ) -> Graph<'a> {
        let nodes = nodes.into();
        assert_eq!(nodes.len(), edges.len(), "each node has a list of edges");
        Graph {
            facts,
            nodes,
            edges,
            incoming: OnceLock::new(),
        }
    }

    /// The number of nodes.
    pub fn len(&self) -> usize {
        self.nodes.len()
    }

    /// Whether the graph has no node.
    pub fn is_empty(&self) -> bool {
        self.nodes.is_empty()
    }

    /// The path of a node.
    pub fn node(&self, node: usize) -> &Path {
        &self.nodes[node]
    }

    /// The edges of a node, in the order of their first references.
    pub fn edges(&self, node: usize) -> &[Edge<'a>] {
        &self.edges[node]
    }

    /// The incoming edges of a node: edges from other nodes that lead to `node`, in node order.
    pub fn incoming(&self, node: usize) -> Vec<IncomingEdge<'a>> {
        let all = self.incoming.get_or_init(|| {
            let mut found: Vec<Vec<IncomingEdge<'a>>> = vec![Vec::new(); self.edges.len()];
            for (from, edges) in self.edges.iter().enumerate() {
                for edge in edges {
                    found[edge.to].push(IncomingEdge {
                        from,
                        fact: edge.fact,
                        target: edge.target,
                    });
                }
            }
            found
        });
        all.get(node).cloned().unwrap_or_default()
    }

    /// The fact of the reference that makes an edge, by the node and the number of its edge.
    pub fn fact(&self, from: usize, edge: usize) -> &'a Fact {
        &self.facts.facts[self.edges[from][edge].fact]
    }

    /// The step that an edge gives in a report, by the node and the number of its edge.
    pub fn step(&self, from: usize, edge: usize) -> Step {
        let fact = self.fact(from, edge);
        let edge = &self.edges[from][edge];
        let What::Reference(reference) = &fact.what else {
            unreachable!("an edge comes from a reference")
        };
        Step {
            from: self.nodes[from].clone(),
            to: self.nodes[edge.to].clone(),
            file: fact.file.clone(),
            line: fact.line,
            column: fact.column,
            target: edge.target.to_vec(),
            kind: reference.kind.clone(),
        }
    }

    /// The tangles: each group of two or more nodes that all reach each other, once, in the
    /// order of their first nodes (SPEC 4.5).
    pub fn tangles(&self) -> Vec<Tangle> {
        let components = components(&self.edges);
        let mut members: Vec<Vec<usize>> = vec![Vec::new(); self.len()];
        for (node, &component) in components.iter().enumerate() {
            members[component].push(node);
        }
        let mut tangles = Vec::new();
        let mut reached_by: Vec<Option<(usize, usize)>> = Vec::new();
        let mut visited: Vec<usize> = Vec::new();
        let mut queue: VecDeque<usize> = VecDeque::new();
        for start in 0..self.len() {
            // A tangle is reported at its first node: after that, its list is empty.
            let members = &mut members[components[start]];
            if members.len() < 2 {
                continue;
            }
            if reached_by.is_empty() {
                reached_by.resize(self.len(), None);
            }
            let cycle = shortest_cycle(
                start,
                &self.edges,
                &components,
                &mut reached_by,
                &mut visited,
                &mut queue,
            );
            tangles.push(Tangle {
                members: std::mem::take(members),
                cycle,
            });
        }
        tangles
    }

    /// For each node: a number that the nodes of its tangle share, or `None` when the node is
    /// in no tangle.
    pub(crate) fn tangle_of(&self) -> Vec<Option<usize>> {
        let components = components(&self.edges);
        let mut sizes = vec![0usize; self.len()];
        for &component in &components {
            sizes[component] += 1;
        }
        components
            .into_iter()
            .map(|component| (sizes[component] > 1).then_some(component))
            .collect()
    }

    /// For each node: whether it is a root, or a chain of edges leads from a root to it.
    pub fn reached_from(&self, is_root: impl Fn(usize) -> bool) -> Vec<bool> {
        let mut reached: Vec<bool> = (0..self.len()).map(is_root).collect();
        let mut queue: VecDeque<usize> = (0..reached.len()).filter(|&node| reached[node]).collect();
        while let Some(node) = queue.pop_front() {
            for edge in &self.edges[node] {
                if !reached[edge.to] {
                    reached[edge.to] = true;
                    queue.push_back(edge.to);
                }
            }
        }
        reached
    }

    /// A search for the shortest chains to the nodes that are an end. It is made once for
    /// all starts.
    pub fn search(&self, is_end: impl Fn(usize) -> bool) -> Search<'_, 'a> {
        let ends: Vec<bool> = (0..self.len()).map(is_end).collect();
        let distance = distance_to_end(&self.edges, &ends);
        Search {
            graph: self,
            ends,
            distance,
            found_by: vec![None; self.len()],
            found: Vec::new(),
            queue: VecDeque::new(),
        }
    }
}

/// The shortest chains of a graph to its ends. See [`Graph::search`].
#[derive(Debug)]
pub struct Search<'g, 'a> {
    graph: &'g Graph<'a>,
    ends: Vec<bool>,
    /// For each node: the number of edges of a shortest chain to an end, or `NEVER`.
    distance: Vec<usize>,
    /// For each node that the last search found: the node and the edge that led to it.
    found_by: Vec<Option<(usize, usize)>>,
    found: Vec<usize>,
    queue: VecDeque<usize>,
}

impl Search<'_, '_> {
    /// A shortest chain from `start` to an end. The search is breadth-first with the edges
    /// of each node in their order, so the result does not depend on chance. `None`: no
    /// chain leads from the node to an end.
    pub fn chain(&mut self, start: usize) -> Option<Chain> {
        // A search from a node that no chain leads from to an end finds nothing.
        if self.distance[start] == NEVER {
            return None;
        }
        for node in self.found.drain(..) {
            self.found_by[node] = None;
        }
        self.queue.clear();
        self.queue.push_back(start);
        while let Some(node) = self.queue.pop_front() {
            if self.ends[node] {
                let mut steps = Vec::new();
                let mut current = node;
                while let Some(step) = self.found_by[current] {
                    steps.push(step);
                    current = step.0;
                }
                steps.reverse();
                return Some(Chain { steps, end: node });
            }
            for (number, edge) in self.graph.edges[node].iter().enumerate() {
                // The search is breadth-first, so it ends at a nearest end. A node that is
                // not one step nearer to an end is on no shortest chain, and the nodes on
                // the shortest chains keep their order without it.
                if self.distance[edge.to] + 1 == self.distance[node]
                    && self.found_by[edge.to].is_none()
                {
                    self.found_by[edge.to] = Some((node, number));
                    self.found.push(edge.to);
                    self.queue.push_back(edge.to);
                }
            }
        }
        unreachable!("a chain leads from the node to an end")
    }
}

/// The distance of a node from which no path of edges leads to an end.
const NEVER: usize = usize::MAX - 1;

/// For each node: the number of edges of a shortest path from it to an end, or `NEVER`.
fn distance_to_end(edges: &[Vec<Edge<'_>>], ends: &[bool]) -> Vec<usize> {
    let mut sources: Vec<Vec<usize>> = vec![Vec::new(); edges.len()];
    for (from, list) in edges.iter().enumerate() {
        for edge in list {
            sources[edge.to].push(from);
        }
    }
    let mut distance: Vec<usize> = ends
        .iter()
        .map(|&end| if end { 0 } else { NEVER })
        .collect();
    let mut queue: VecDeque<usize> = (0..edges.len())
        .filter(|&node| distance[node] == 0)
        .collect();
    while let Some(node) = queue.pop_front() {
        for &source in &sources[node] {
            if distance[source] == NEVER {
                distance[source] = distance[node] + 1;
                queue.push_back(source);
            }
        }
    }
    distance
}

/// The strongly connected component of each node, as a number. Tarjan's algorithm without
/// recursion, so that a long chain of nodes does not use up the call stack.
fn components(edges: &[Vec<Edge<'_>>]) -> Vec<usize> {
    const NONE: usize = usize::MAX;
    let count = edges.len();
    let mut index = vec![NONE; count];
    let mut low = vec![0; count];
    let mut on_stack = vec![false; count];
    let mut component = vec![NONE; count];
    let mut stack: Vec<usize> = Vec::new();
    let mut next_index = 0;
    let mut next_component = 0;

    for root in 0..count {
        if index[root] != NONE {
            continue;
        }
        // Each entry is a node and the number of its edges that are done.
        let mut work: Vec<(usize, usize)> = vec![(root, 0)];
        index[root] = next_index;
        low[root] = next_index;
        next_index += 1;
        stack.push(root);
        on_stack[root] = true;

        while let Some(&(node, done)) = work.last() {
            if let Some(edge) = edges[node].get(done) {
                work.last_mut().expect("not empty").1 += 1;
                let to = edge.to;
                if index[to] == NONE {
                    index[to] = next_index;
                    low[to] = next_index;
                    next_index += 1;
                    stack.push(to);
                    on_stack[to] = true;
                    work.push((to, 0));
                } else if on_stack[to] {
                    low[node] = low[node].min(index[to]);
                }
                continue;
            }
            work.pop();
            if low[node] == index[node] {
                loop {
                    let member = stack.pop().expect("the node is on the stack");
                    on_stack[member] = false;
                    component[member] = next_component;
                    if member == node {
                        break;
                    }
                }
                next_component += 1;
            }
            if let Some(&(parent, _)) = work.last() {
                low[parent] = low[parent].min(low[node]);
            }
        }
    }
    component
}

/// A shortest cycle through `start`, as pairs of node and edge number. Breadth-first, with
/// the edges of each node in their order, so the result does not depend on chance.
fn shortest_cycle(
    start: usize,
    edges: &[Vec<Edge<'_>>],
    components: &[usize],
    reached_by: &mut [Option<(usize, usize)>],
    visited: &mut Vec<usize>,
    queue: &mut VecDeque<usize>,
) -> Vec<(usize, usize)> {
    for node in visited.drain(..) {
        reached_by[node] = None;
    }
    queue.clear();
    queue.push_back(start);
    while let Some(node) = queue.pop_front() {
        for (number, edge) in edges[node].iter().enumerate() {
            if edge.to == start {
                let mut path = vec![(node, number)];
                let mut current = node;
                while let Some(step) = reached_by[current] {
                    path.push(step);
                    current = step.0;
                }
                path.reverse();
                return path;
            }
            if components[edge.to] == components[start] && reached_by[edge.to].is_none() {
                reached_by[edge.to] = Some((node, number));
                visited.push(edge.to);
                queue.push_back(edge.to);
            }
        }
    }
    unreachable!("every node of a tangle is on a cycle")
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::check::Custom;
    use crate::eval::evaluate;
    use crate::model::{Certainty, Fact, Reference};
    use crate::rule::{Constraint, Include, Rule, Subjects};

    /// Naive all-pairs reachability by BFS from each node.
    fn reaches_matrix(edges: &[Vec<Edge<'_>>]) -> Vec<Vec<bool>> {
        let count = edges.len();
        let mut reaches = vec![vec![false; count]; count];
        for (start, row) in reaches.iter_mut().enumerate() {
            let mut queue = VecDeque::from([start]);
            row[start] = true;
            while let Some(node) = queue.pop_front() {
                for edge in &edges[node] {
                    if !row[edge.to] {
                        row[edge.to] = true;
                        queue.push_back(edge.to);
                    }
                }
            }
        }
        reaches
    }

    /// Naive shortest cycle length through `start` over all edges.
    fn plain_shortest_cycle_len(start: usize, edges: &[Vec<Edge<'_>>]) -> usize {
        let mut dist = vec![usize::MAX; edges.len()];
        let mut queue = VecDeque::new();
        for edge in &edges[start] {
            if edge.to == start {
                return 1;
            }
            if dist[edge.to] == usize::MAX {
                dist[edge.to] = 1;
                queue.push_back(edge.to);
            }
        }
        while let Some(node) = queue.pop_front() {
            for edge in &edges[node] {
                if edge.to == start {
                    return dist[node] + 1;
                }
                if dist[edge.to] == usize::MAX {
                    dist[edge.to] = dist[node] + 1;
                    queue.push_back(edge.to);
                }
            }
        }
        unreachable!("node in a tangle has a cycle")
    }

    #[test]
    fn tangles_incoming_and_edges_match_plain_oracles() {
        let mut state: u64 = 0xD1B5_4A32_D192_ED03;
        let mut next = |below: usize| {
            state = state
                .wrapping_mul(6_364_136_223_846_793_005)
                .wrapping_add(1_442_695_040_888_963_407);
            (state >> 33) as usize % below
        };

        for round in 0..150 {
            let count = 2 + next(10);
            let units: Vec<Path> = (0..count).map(|u| vec![format!("u{u}")]).collect();
            let mut facts = Vec::new();
            // Include duplicate and interleaved facts (and high-revisit runs on round 0) to
            // exercise both stamp deduplication and the hash-set fallback in `Scope::edges`.
            let fact_count = if round == 0 {
                400
            } else {
                count + next(count * 3)
            };
            let mut expected_edges: Vec<Vec<(usize, usize)>> = vec![Vec::new(); count];
            for line in 0..fact_count {
                let from = if round == 0 {
                    line % count
                } else {
                    next(count)
                };
                let to = next(count);
                let position = facts.len();
                facts.push(Fact {
                    unit: units[from].clone(),
                    file: format!("u{from}.rs"),
                    line: (line + 1) as u32,
                    column: 1,
                    tags: Vec::new(),
                    note: None,
                    item: None,
                    what: What::Reference(Reference {
                        target: units[to].clone(),
                        aliases: Vec::new(),
                        kind: "use".to_owned(),
                        certainty: Certainty::Exact,
                        properties: Vec::new(),
                    }),
                });
                if from != to && !expected_edges[from].iter().any(|&(t, _)| t == to) {
                    expected_edges[from].push((to, position));
                }
            }
            let fact_set = FactSet {
                separator: "::".to_owned(),
                units,
                kinds: vec!["use".to_owned()],
                facts,
                ..FactSet::default()
            };
            let check = Custom::new(move |scope: &crate::check::Scope<'_>| {
                let graph = scope.unit_graph();
                // 1. `Scope::edges` matches naive first-fact deduplication.
                for (node, expected) in expected_edges.iter().enumerate() {
                    let actual: Vec<(usize, usize)> =
                        graph.edges(node).iter().map(|e| (e.to, e.fact)).collect();
                    assert_eq!(&actual, expected, "round {round}, node {node}");
                }
                // 2. Cached `Graph::incoming` matches naive reverse scan on repeated calls.
                for node in 0..graph.len() {
                    let mut plain = Vec::new();
                    for from in 0..graph.len() {
                        for edge in graph.edges(from) {
                            if edge.to == node {
                                plain.push((from, edge.fact));
                            }
                        }
                    }
                    let first: Vec<(usize, usize)> = graph
                        .incoming(node)
                        .iter()
                        .map(|e| (e.from, e.fact))
                        .collect();
                    let second: Vec<(usize, usize)> = graph
                        .incoming(node)
                        .iter()
                        .map(|e| (e.from, e.fact))
                        .collect();
                    assert_eq!(first, plain, "round {round}, incoming({node})");
                    assert_eq!(second, plain, "round {round}, cached incoming({node})");
                }
                assert!(graph.incoming(graph.len()).is_empty());
                // 3. `Graph::tangles` (Tarjan SCC + BFS) matches naive reachability oracle.
                let reaches = reaches_matrix(&graph.edges);
                let mut seen = vec![false; graph.len()];
                let mut expected_members = Vec::new();
                for start in 0..graph.len() {
                    if seen[start] {
                        continue;
                    }
                    let members: Vec<usize> = (0..graph.len())
                        .filter(|&other| reaches[start][other] && reaches[other][start])
                        .collect();
                    for &member in &members {
                        seen[member] = true;
                    }
                    if members.len() >= 2 {
                        expected_members.push(members);
                    }
                }
                let tangles = graph.tangles();
                let actual_members: Vec<Vec<usize>> =
                    tangles.iter().map(|t| t.members.clone()).collect();
                assert_eq!(actual_members, expected_members, "round {round} tangles");
                for tangle in &tangles {
                    let start = tangle.members[0];
                    assert_eq!(
                        tangle.cycle.len(),
                        plain_shortest_cycle_len(start, &graph.edges),
                        "round {round} shortest cycle length for {start}"
                    );
                    let mut current = start;
                    for &(from, edge_idx) in &tangle.cycle {
                        assert_eq!(from, current);
                        current = graph.edges(from)[edge_idx].to;
                    }
                    assert_eq!(current, start);
                }
                Vec::new()
            });
            let rule = Rule::new(
                "oracle",
                Subjects {
                    include: Include::All,
                    except: None,
                },
                Constraint::Custom(check),
            );
            assert_eq!(evaluate(&rule, &fact_set), Ok(Vec::new()));
        }
    }
}
