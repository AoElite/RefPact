//! Diagrams of the graph that a rule sees (SPEC 4.17): the subjects of the rule, its slices,
//! or a set of layers, and the references between them after the filters and the exemptions.

use std::cell::RefCell;
use std::fmt::Write as _;

use crate::check::{Check, Checker, Scope, Setup};
use crate::error::{Role, RuleError};
use crate::eval::Prepared;
use crate::graph::{Graph, Slices};
use crate::model::{RawPattern, Slice};
use crate::pattern::Pattern;
use crate::report::PathFormat;
use crate::rule::Rule;
use crate::violation::Violation;

/// The text form of a diagram.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
#[non_exhaustive]
pub enum DiagramFormat {
    /// A Mermaid flowchart. Markdown viewers that know Mermaid draw it from a fenced block
    /// ` ```mermaid `.
    #[default]
    Mermaid,
    /// A Graphviz graph in the DOT language.
    Dot,
    /// The Mermaid flowchart in a fenced block ` ```mermaid `: the text of a Markdown file.
    Markdown,
}

impl DiagramFormat {
    /// The format as the specification writes it.
    pub fn as_str(self) -> &'static str {
        match self {
            DiagramFormat::Mermaid => "mermaid",
            DiagramFormat::Dot => "dot",
            DiagramFormat::Markdown => "markdown",
        }
    }

    /// The format of a diagram in a file, by the extension of its name, in upper or lower case: `.md` is
    /// [`Markdown`](DiagramFormat::Markdown), `.mmd` and `.mermaid` are
    /// [`Mermaid`](DiagramFormat::Mermaid), `.dot` and `.gv` are
    /// [`Dot`](DiagramFormat::Dot). An error: the name has another extension, or none, and
    /// the text says which extensions a name can have.
    pub fn of_file(name: &str) -> Result<DiagramFormat, String> {
        let extension = name.rsplit_once('.').map(|(_, extension)| extension);
        match extension.map(str::to_ascii_lowercase).as_deref() {
            Some("md") => Ok(DiagramFormat::Markdown),
            Some("mmd" | "mermaid") => Ok(DiagramFormat::Mermaid),
            Some("dot" | "gv") => Ok(DiagramFormat::Dot),
            _ => Err(format!(
                "the name of the diagram file {name} must end in .md, .mmd, .mermaid, .dot or .gv"
            )),
        }
    }
}

/// The report of a diagram file whose text is not the diagram of the rule (SPEC 4.17).
pub fn render_stale_diagram(rule: &str, file: &str) -> String {
    format!(
        "rule `{rule}`: the diagram {file} is not the diagram of the code.\n\
         Run the tests with ARCHRULES_DIAGRAM=update to write the diagram again."
    )
}

/// A layer of a diagram of layers: see [`DiagramNodes::Layers`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DiagramLayer {
    /// The name of the layer, which is the label of its node.
    pub name: String,
    /// The units of the layer: unit patterns, which match units exactly.
    pub units: Vec<RawPattern>,
    /// The layers that the layer must not use, by their position in the list of layers. An
    /// edge to one of them is drawn in red. A position outside the list is ignored.
    pub must_not_use: Vec<usize>,
}

/// What the nodes of a diagram are.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub enum DiagramNodes<'a> {
    /// One node for each subject of the rule.
    #[default]
    Subjects,
    /// One node for each slice of the subjects, as for `must_be_acyclic` with slices.
    Slices(&'a [Slice]),
    /// One node for each layer, from the top to the bottom. A subject is in the first layer
    /// that has a pattern that matches it, and in no node when no layer matches it.
    Layers(&'a [DiagramLayer]),
}

/// The color of what a diagram marks: a cycle, or a use that the layers forbid.
const MARK_COLOR: &str = "#d62728";

impl Prepared {
    /// The diagram of what a rule sees (SPEC 4.17). The nodes are given by `nodes`. An edge
    /// is a reference that the rule sees between two nodes. The constraint of the rule is not
    /// evaluated.
    ///
    /// For subjects and slices, the nodes and edges of a cycle are drawn in red, from left to
    /// right. For layers, the edges to a layer that a layer must not use are drawn in red,
    /// from the top to the bottom.
    ///
    /// The errors are those of the subjects, the filters, the exemptions, and the slices or
    /// the patterns of the layers.
    pub fn diagram(
        &self,
        rule: &Rule,
        nodes: DiagramNodes<'_>,
        format: DiagramFormat,
    ) -> Result<String, Vec<RuleError>> {
        let draw = Draw {
            name: &rule.name,
            nodes,
            format,
            path_format: PathFormat::of(self.facts()),
            text: RefCell::new(String::new()),
        };
        self.evaluate_check(rule, &draw)?;
        Ok(draw.text.into_inner())
    }
}

/// The check that draws the diagram instead of finding violations.
struct Draw<'r> {
    name: &'r str,
    nodes: DiagramNodes<'r>,
    format: DiagramFormat,
    path_format: PathFormat,
    text: RefCell<String>,
}

/// The valid nodes of a diagram, from the setup.
enum ValidNodes<'r> {
    Graph(Option<Slices>),
    Layers(&'r [DiagramLayer], Vec<Vec<Pattern>>),
}

impl Check for Draw<'_> {
    fn prepare<'c>(&'c self, setup: &mut Setup<'_>) -> Box<dyn Checker + 'c> {
        let valid = match self.nodes {
            DiagramNodes::Subjects => ValidNodes::Graph(None),
            DiagramNodes::Slices(raw) => ValidNodes::Graph(Some(setup.slices(raw))),
            DiagramNodes::Layers(layers) => {
                let patterns = layers
                    .iter()
                    .map(|layer| setup.units(&layer.units, Role::Layer))
                    .collect();
                ValidNodes::Layers(layers, patterns)
            }
        };
        Box::new(move |scope: &Scope<'_>| -> Vec<Violation> {
            let picture = match &valid {
                ValidNodes::Graph(slices) => {
                    graph_picture(&scope.subject_graph(slices.as_ref()), &self.path_format)
                }
                ValidNodes::Layers(layers, patterns) => layer_picture(scope, layers, patterns),
            };
            *self.text.borrow_mut() = match self.format {
                DiagramFormat::Mermaid => mermaid(self.name, &picture),
                DiagramFormat::Dot => dot(self.name, &picture),
                DiagramFormat::Markdown => {
                    format!("```mermaid\n{}```\n", mermaid(self.name, &picture))
                }
            };
            Vec::new()
        })
    }
}

/// What a diagram draws, whatever its format.
struct Picture {
    /// The direction of the edges: `LR` from left to right, `TB` from the top to the bottom.
    direction: &'static str,
    /// The label of each node.
    labels: Vec<String>,
    /// Whether each node is marked in red.
    marked: Vec<bool>,
    /// The edges in order, each as its two nodes and whether it is marked in red.
    edges: Vec<(usize, usize, bool)>,
}

/// The picture of a graph of subjects or slices: the cycles are marked.
fn graph_picture(graph: &Graph<'_>, format: &PathFormat) -> Picture {
    let tangle = graph.tangle_of();
    let mut edges = Vec::new();
    for from in 0..graph.len() {
        for edge in graph.edges(from) {
            let cycle = tangle[from].is_some() && tangle[from] == tangle[edge.to];
            edges.push((from, edge.to, cycle));
        }
    }
    Picture {
        direction: "LR",
        labels: (0..graph.len())
            .map(|node| format.print(graph.node(node)))
            .collect(),
        marked: tangle.iter().map(Option::is_some).collect(),
        edges,
    }
}

/// The picture of the layers: the uses that the layers forbid are marked.
fn layer_picture(scope: &Scope<'_>, layers: &[DiagramLayer], patterns: &[Vec<Pattern>]) -> Picture {
    let units = &scope.facts().units;
    let layer_of_unit: Vec<Option<usize>> = (0..units.len())
        .map(|unit| {
            if !scope.selects(unit) {
                return None;
            }
            let matches =
                |list: &Vec<Pattern>| list.iter().any(|pattern| pattern.matches(&units[unit]));
            patterns.iter().position(matches)
        })
        .collect();
    let mut edges = Vec::new();
    for (from, list) in scope
        .edges(layers.len(), |unit| layer_of_unit[unit])
        .iter()
        .enumerate()
    {
        for edge in list {
            let forbidden = layers[from].must_not_use.contains(&edge.to);
            edges.push((from, edge.to, forbidden));
        }
    }
    Picture {
        direction: "TB",
        labels: layers.iter().map(|layer| layer.name.clone()).collect(),
        marked: vec![false; layers.len()],
        edges,
    }
}

/// A Mermaid flowchart, with the name of the rule as its title.
fn mermaid(name: &str, picture: &Picture) -> String {
    let mut text = String::with_capacity(64 + picture.labels.len() * 32 + picture.edges.len() * 20);
    let _ = write!(
        text,
        "---\ntitle: \"{}\"\n---\nflowchart {}\n",
        name.replace('\\', "\\\\").replace('"', "\\\""),
        picture.direction
    );
    for (node, label) in picture.labels.iter().enumerate() {
        let _ = write!(text, "    n{node}[\"");
        push_mermaid_label(&mut text, label);
        text.push_str("\"]\n");
    }
    for &(from, to, _) in &picture.edges {
        let _ = writeln!(text, "    n{from} --> n{to}");
    }
    let mut first_marked = true;
    for (node, &marked) in picture.marked.iter().enumerate() {
        if marked {
            if first_marked {
                let _ = write!(
                    text,
                    "    classDef cycle stroke:{MARK_COLOR},stroke-width:2px\n    class "
                );
                first_marked = false;
            } else {
                text.push(',');
            }
            let _ = write!(text, "n{node}");
        }
    }
    if !first_marked {
        text.push_str(" cycle\n");
    }
    let mut first_link = true;
    for (number, &(_, _, mark)) in picture.edges.iter().enumerate() {
        if mark {
            if first_link {
                text.push_str("    linkStyle ");
                first_link = false;
            } else {
                text.push(',');
            }
            let _ = write!(text, "{number}");
        }
    }
    if !first_link {
        let _ = writeln!(text, " stroke:{MARK_COLOR},stroke-width:2px");
    }
    text
}

/// Appends a Mermaid node label, which is in double quotes: Mermaid writes characters with a
/// meaning there as `#name;`.
fn push_mermaid_label(label: &mut String, text: &str) {
    for char in text.chars() {
        match char {
            '#' => label.push_str("#35;"),
            '"' => label.push_str("#quot;"),
            '<' => label.push_str("#lt;"),
            '>' => label.push_str("#gt;"),
            other => label.push(other),
        }
    }
}

#[cfg(test)]
fn mermaid_label(text: &str) -> String {
    let mut label = String::with_capacity(text.len());
    push_mermaid_label(&mut label, text);
    label
}

/// A Graphviz digraph, with the name of the rule as its label.
fn dot(name: &str, picture: &Picture) -> String {
    let mut text = String::with_capacity(96 + picture.labels.len() * 40 + picture.edges.len() * 24);
    text.push_str("digraph {\n    label=\"");
    push_dot_text(&mut text, name);
    let _ = write!(
        text,
        "\";\n    rankdir={};\n    node [shape=box];\n",
        picture.direction
    );
    for (node, label) in picture.labels.iter().enumerate() {
        let color = if picture.marked[node] {
            Some(MARK_COLOR)
        } else {
            None
        };
        let _ = write!(text, "    n{node} [label=\"");
        push_dot_text(&mut text, label);
        text.push('"');
        if let Some(color) = color {
            let _ = write!(text, ", color=\"{color}\"");
        }
        text.push_str("];\n");
    }
    for &(from, to, mark) in &picture.edges {
        let _ = write!(text, "    n{from} -> n{to}");
        if mark {
            let _ = write!(text, " [color=\"{MARK_COLOR}\"]");
        }
        text.push_str(";\n");
    }
    text.push_str("}\n");
    text
}

/// Appends text in a DOT string in double quotes.
fn push_dot_text(out: &mut String, text: &str) {
    let bytes = text.as_bytes();
    let mut run = 0;
    for (index, &byte) in bytes.iter().enumerate() {
        if byte == b'\\' || byte == b'"' {
            out.push_str(&text[run..index]);
            out.push('\\');
            out.push(byte as char);
            run = index + 1;
        }
    }
    out.push_str(&text[run..]);
}

#[cfg(test)]
fn dot_text(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    push_dot_text(&mut out, text);
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn labels_escape_what_mermaid_reads() {
        assert_eq!(mermaid_label("a#\"<b>"), "a#35;#quot;#lt;b#gt;");
        assert_eq!(dot_text("a\\\"b"), "a\\\\\\\"b");
    }

    #[test]
    fn the_extension_of_a_file_gives_the_format() {
        let formats =
            ["docs/A.MD", "a.mmd", "a.b.mermaid", "a.dot", "a.gv"].map(DiagramFormat::of_file);
        let names = formats.map(|format| format.map(DiagramFormat::as_str));
        assert_eq!(
            names,
            ["markdown", "mermaid", "mermaid", "dot", "dot"].map(Ok)
        );
        let message = |name: &str| {
            format!(
                "the name of the diagram file {name} must end in .md, .mmd, .mermaid, .dot or .gv"
            )
        };
        assert_eq!(DiagramFormat::of_file("a.txt"), Err(message("a.txt")));
        assert_eq!(DiagramFormat::of_file("md"), Err(message("md")));
    }
}
