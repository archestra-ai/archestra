//! Byte-exact results of the editor on files of many styles.

use serde_json::{Value, json};

use super::*;

fn path(keys: &[&str]) -> Vec<String> {
    keys.iter().map(|key| (*key).to_owned()).collect()
}

fn doc(text: &str) -> Document {
    Document::parse(text.as_bytes()).expect("parse")
}

fn set(text: &str, keys: &[&str], value: Value) -> String {
    doc(text)
        .set(&path(keys), &value)
        .expect("set")
        .text()
        .to_owned()
}

fn remove(text: &str, keys: &[&str]) -> String {
    doc(text)
        .remove(&path(keys))
        .expect("remove")
        .text()
        .to_owned()
}

const TWO: &str = "{\n  \"a\": 1,\n  \"b\": {\n    \"c\": true\n  }\n}\n";

#[test]
fn two_spaces() {
    assert_eq!(
        set(TWO, &["b", "d"], json!("x")),
        "{\n  \"a\": 1,\n  \"b\": {\n    \"c\": true,\n    \"d\": \"x\"\n  }\n}\n"
    );
    assert_eq!(
        set(TWO, &["a"], json!(2)),
        "{\n  \"a\": 2,\n  \"b\": {\n    \"c\": true\n  }\n}\n"
    );
    assert_eq!(
        remove(TWO, &["a"]),
        "{\n  \"b\": {\n    \"c\": true\n  }\n}\n"
    );
    assert_eq!(
        set(TWO, &["e"], json!({"z": 1, "y": [1]})),
        "{\n  \"a\": 1,\n  \"b\": {\n    \"c\": true\n  },\n  \"e\": {\n    \"y\": [\n      1\n    ],\n    \"z\": 1\n  }\n}\n"
    );
}

#[test]
fn four_spaces_tabs_and_crlf() {
    let four = "{\n    \"a\": 1\n}\n";
    assert_eq!(
        set(four, &["b", "c"], json!(2)),
        "{\n    \"a\": 1,\n    \"b\": {\n        \"c\": 2\n    }\n}\n"
    );
    assert_eq!(set(four, &["a"], json!([])), "{\n    \"a\": []\n}\n");

    let tab = "{\n\t\"a\": {\n\t\t\"x\": 0\n\t}\n}";
    assert_eq!(
        set(tab, &["a", "y"], json!({"k": "v"})),
        "{\n\t\"a\": {\n\t\t\"x\": 0,\n\t\t\"y\": {\n\t\t\t\"k\": \"v\"\n\t\t}\n\t}\n}"
    );
    assert_eq!(remove(tab, &["a", "x"]), "{\n\t\"a\": {}\n}");

    let crlf = "{\r\n  \"a\": 1,\r\n  \"b\": 2\r\n}\r\n";
    assert_eq!(
        set(crlf, &["c"], json!({"d": 3})),
        "{\r\n  \"a\": 1,\r\n  \"b\": 2,\r\n  \"c\": {\r\n    \"d\": 3\r\n  }\r\n}\r\n"
    );
    assert_eq!(remove(crlf, &["b"]), "{\r\n  \"a\": 1\r\n}\r\n");
    let empty_crlf = "{\r\n  \"m\": {}\r\n}\r\n";
    assert_eq!(
        set(empty_crlf, &["m", "k"], json!(1)),
        "{\r\n  \"m\": {\r\n    \"k\": 1\r\n  }\r\n}\r\n"
    );
}

#[test]
fn single_line_files_stay_on_one_line() {
    assert_eq!(
        set("{\"a\": 1, \"b\": 2}", &["c"], json!({"x": [1, 2]})),
        "{\"a\": 1, \"b\": 2, \"c\": {\"x\": [1, 2]}}"
    );
    assert_eq!(set("{\"a\":1}", &["b"], json!(2)), "{\"a\":1,\"b\":2}");
    assert_eq!(set("{\"a\": 1}", &["b"], json!(2)), "{\"a\": 1, \"b\": 2}");
    assert_eq!(
        set("{\"a\": {}}\n", &["a", "b"], json!(true)),
        "{\"a\": {\"b\": true}}\n"
    );
    assert_eq!(
        remove("{\"a\": 1, \"b\": 2, \"c\": 3}", &["b"]),
        "{\"a\": 1, \"c\": 3}"
    );
}

#[test]
fn nested_parents_are_created() {
    let text = "{\n  \"a\": 1\n}\n";
    let document = doc(text);
    assert_eq!(
        missing_parents(document.value(), &path(&["x", "y", "z"])),
        2
    );
    assert_eq!(missing_parents(document.value(), &path(&["a"])), 0);
    assert_eq!(
        set(text, &["x", "y", "z"], json!(1)),
        "{\n  \"a\": 1,\n  \"x\": {\n    \"y\": {\n      \"z\": 1\n    }\n  }\n}\n"
    );
    assert_eq!(
        doc(text)
            .set(&path(&["a", "b"]), &json!(1))
            .expect_err("a is 1"),
        JsonError::ParentNotAnObject("a".to_owned())
    );
}

#[test]
fn empty_objects_empty_files_and_missing_files() {
    assert_eq!(set("{}\n", &["a"], json!(1)), "{\n  \"a\": 1\n}\n");
    assert_eq!(set("{}", &["a"], json!(1)), "{\n  \"a\": 1\n}");
    assert_eq!(
        set("{\n  \"m\": {}\n}\n", &["m", "k"], json!("v")),
        "{\n  \"m\": {\n    \"k\": \"v\"\n  }\n}\n"
    );
    assert_eq!(
        set("", &["a", "b"], json!(1)),
        "{\n  \"a\": {\n    \"b\": 1\n  }\n}\n"
    );
    assert_eq!(set("  \n", &["a"], json!(1)), "{\n  \"a\": 1\n}\n");
    assert_eq!(
        Document::empty()
            .set(&path(&["a"]), &json!(1))
            .expect("set")
            .text(),
        "{\n  \"a\": 1\n}\n"
    );
    assert!(doc("").is_empty_object());
    assert!(doc(" {\n}\n").is_empty_object());
}

#[test]
fn a_byte_order_mark_and_a_missing_final_newline_stay() {
    let bom = "\u{feff}{\n  \"a\": 1\n}\n";
    assert_eq!(
        set(bom, &["b"], json!(2)),
        "\u{feff}{\n  \"a\": 1,\n  \"b\": 2\n}\n"
    );
    assert_eq!(remove(bom, &["a"]), "\u{feff}{}\n");
    assert_eq!(
        set("\u{feff}", &["a"], json!(1)),
        "\u{feff}{\n  \"a\": 1\n}\n"
    );
    let bare = "{\n  \"a\": 1\n}";
    assert_eq!(set(bare, &["b"], json!(2)), "{\n  \"a\": 1,\n  \"b\": 2\n}");
}

#[test]
fn removing_the_only_first_middle_and_last_member() {
    assert_eq!(remove("{\n  \"a\": 1\n}\n", &["a"]), "{}\n");
    let three = "{\n  \"a\": 1,\n  \"b\": 2,\n  \"c\": 3\n}\n";
    assert_eq!(remove(three, &["a"]), "{\n  \"b\": 2,\n  \"c\": 3\n}\n");
    assert_eq!(remove(three, &["b"]), "{\n  \"a\": 1,\n  \"c\": 3\n}\n");
    assert_eq!(remove(three, &["c"]), "{\n  \"a\": 1,\n  \"b\": 2\n}\n");
    // A missing key or parent is no change.
    assert_eq!(remove(three, &["x"]), three);
    assert_eq!(remove(three, &["x", "y"]), three);
    assert_eq!(remove(three, &["a", "y"]), three);
}

#[test]
fn lists_get_and_lose_elements() {
    let text = "{\n  \"permissions\": {\n    \"allow\": [\n      \"x\"\n    ]\n  }\n}\n";
    let at = path(&["permissions", "allow"]);
    let pushed = doc(text).push(&at, &json!("y")).expect("push");
    assert_eq!(
        pushed.text(),
        "{\n  \"permissions\": {\n    \"allow\": [\n      \"x\",\n      \"y\"\n    ]\n  }\n}\n"
    );
    assert_eq!(
        pushed
            .remove_equal(&at, &json!("y"))
            .expect("remove")
            .text(),
        text
    );

    let empty = "{\n  \"allow\": []\n}\n";
    let at = path(&["allow"]);
    let pushed = doc(empty).push(&at, &json!("y")).expect("push");
    assert_eq!(pushed.text(), "{\n  \"allow\": [\n    \"y\"\n  ]\n}\n");
    assert_eq!(
        pushed
            .remove_equal(&at, &json!("y"))
            .expect("remove")
            .text(),
        empty
    );

    assert_eq!(
        doc("{\"l\": [\"a\", \"b\", \"a\"]}")
            .remove_equal(&path(&["l"]), &json!("a"))
            .expect("remove")
            .text(),
        "{\"l\": [\"b\"]}"
    );
    assert_eq!(
        doc("{\"l\": 1}")
            .push(&path(&["l"]), &json!("a"))
            .expect_err("not a list"),
        JsonError::NotAList("l".to_owned())
    );
}

#[test]
fn an_edit_followed_by_its_inverse_gives_the_original_bytes() {
    for text in [
        TWO,
        // An object whose only member goes has no indentation left to copy,
        // so these keep a second member.
        "{\n    \"a\": 1,\n    \"z\": 2\n}\n",
        "{\n\t\"a\": 1,\n\t\"z\": 2\n}",
        "{\r\n  \"a\": 1\r\n}\r\n",
        "{\"a\": 1, \"b\": [1, 2]}",
        "\u{feff}{\n  \"a\": {\n    \"x\": [\n      \"q\"\n    ]\n  }\n}",
        "{}\n",
    ] {
        let original = doc(text);
        // A new key, then its removal.
        let added = original
            .set(&path(&["new", "k"]), &json!({"v": [1]}))
            .expect("set");
        assert_eq!(added.remove(&path(&["new"])).expect("remove").text(), text);
        // A replaced value, then the old value back.
        if let Some(old) = original.get(&path(&["a"])).cloned() {
            let replaced = original.set(&path(&["a"]), &json!("other")).expect("set");
            assert_eq!(replaced.set(&path(&["a"]), &old).expect("set").text(), text);
            // A removed key, put back at its place.
            let place = original.position(&path(&["a"])).expect("position");
            let removed = original.remove(&path(&["a"])).expect("remove");
            assert_eq!(
                removed
                    .set_at(&path(&["a"]), &old, place)
                    .expect("put back")
                    .text(),
                text,
                "{text:?}"
            );
        }
    }
    // The middle member of three, put back at its place.
    let three = "{\n  \"a\": 1,\n  \"b\": 2,\n  \"c\": 3\n}\n";
    for key in ["a", "b", "c"] {
        let place = doc(three).position(&path(&[key])).expect("position");
        let removed = doc(three).remove(&path(&[key])).expect("remove");
        let value = doc(three).get(&path(&[key])).cloned().expect("value");
        assert_eq!(
            removed
                .set_at(&path(&[key]), &value, place)
                .expect("put back")
                .text(),
            three
        );
    }
    let single = "{\"a\": 1, \"b\": 2}";
    let removed = doc(single).remove(&path(&["a"])).expect("remove");
    assert_eq!(removed.text(), "{\"b\": 2}");
    assert_eq!(
        removed
            .set_at(&path(&["a"]), &json!(1), 0)
            .expect("put back")
            .text(),
        single
    );
}

#[test]
fn duplicate_keys_escapes_and_other_scripts() {
    let twice = "{\"a\": 1, \"a\": 2}";
    assert_eq!(doc(twice).get(&path(&["a"])), Some(&json!(2)));
    assert_eq!(set(twice, &["a"], json!(3)), "{\"a\": 1, \"a\": 3}");
    assert_eq!(remove(twice, &["a"]), "{}");

    let text = "{\n  \"\\u00e9t\\u00e9\": \"\\\"x\\\"\",\n  \"日本\": {}\n}\n";
    assert_eq!(doc(text).get(&path(&["été"])), Some(&json!("\"x\"")));
    assert_eq!(
        set(text, &["日本", "キー"], json!("値\n")),
        "{\n  \"\\u00e9t\\u00e9\": \"\\\"x\\\"\",\n  \"日本\": {\n    \"キー\": \"値\\n\"\n  }\n}\n"
    );
    assert_eq!(remove(text, &["été"]), "{\n  \"日本\": {}\n}\n");
}

#[test]
fn files_that_cannot_be_edited_are_refused() {
    assert!(matches!(Document::parse(b"{"), Err(JsonError::Invalid(_))));
    assert!(matches!(
        Document::parse(b"{} {}"),
        Err(JsonError::Invalid(_))
    ));
    assert!(matches!(
        Document::parse(b"// c\n{}"),
        Err(JsonError::Invalid(_))
    ));
    assert!(matches!(
        Document::parse(&[0xff, b'{', b'}']),
        Err(JsonError::Invalid(_))
    ));
    assert_eq!(
        Document::parse(b"[]").expect_err("list"),
        JsonError::NotAnObject
    );
    assert_eq!(
        Document::parse(b"\"x\"").expect_err("string"),
        JsonError::NotAnObject
    );
}

#[test]
fn canonical_text_sorts_keys_and_has_no_white_space() {
    let value = json!({"b": 1, "a": {"d": [1, "x\u{e9}\n"], "c": null}});
    assert_eq!(
        canonical(&value),
        "{\"a\":{\"c\":null,\"d\":[1,\"x\u{e9}\\n\"]},\"b\":1}"
    );
    assert_eq!(value_hash(&value), value_hash(&value.clone()));
    assert_ne!(value_hash(&json!(1)), value_hash(&json!("1")));
}

fn remove_all(text: &str, paths: &[&[&str]]) -> String {
    let paths: Vec<Vec<String>> = paths.iter().map(|keys| path(keys)).collect();
    doc(text)
        .remove_all(&paths)
        .expect("remove all")
        .text()
        .to_owned()
}

#[test]
fn many_removals_are_one_edit_with_the_same_text_as_one_by_one() {
    let text = "{\n  \"p\": {\n    \"a\": {\"m\": 1, \"x\": 2},\n    \"b\": {\"x\": 3},\n    \"c\": {\"m\": 4, \"x\": 5, \"n\": 6}\n  },\n  \"x\": 7\n}\n";
    let cases: [&[&[&str]]; 5] = [
        // Members of several objects at once.
        &[&["p", "a", "x"], &["p", "b", "x"], &["p", "c", "x"]],
        // Neighbours, the first and the last member of one object.
        &[&["p", "a"], &["p", "b"]],
        &[&["p", "b"], &["p", "c"]],
        &[&["p", "a"], &["p", "b"], &["p", "c"]],
        // A path inside another that goes, a missing one, and a repeat.
        &[
            &["p", "a", "m"],
            &["p", "a"],
            &["nothing", "x"],
            &["x"],
            &["x"],
        ],
    ];
    for paths in cases {
        let mut one_by_one = doc(text);
        for keys in paths {
            one_by_one = one_by_one.remove(&path(keys)).expect("remove");
        }
        assert_eq!(remove_all(text, paths), one_by_one.text(), "{paths:?}");
    }
    assert_eq!(remove_all(text, &[&["nothing"]]), text);
    assert_eq!(remove_all("", &[&["x"]]), "");
}

#[test]
fn a_value_goes_back_with_its_own_text() {
    // Insertion order, the number text and the spacing of the value stay.
    let original =
        "{\n  \"s\": {\"url\": \"u\", \"type\": \"http\", \"timeout\": 1.50, \"n\": 1e2}\n}\n";
    let document = doc(original);
    let at = path(&["s"]);
    let text = document.text_at(&at).expect("text").to_owned();
    assert_eq!(
        text,
        "{\"url\": \"u\", \"type\": \"http\", \"timeout\": 1.50, \"n\": 1e2}"
    );
    let value = document.get(&at).expect("value").clone();
    let replaced = document.set(&at, &json!({"type": "sse"})).expect("set");
    let back = replaced.put(&at, &value, Some(&text), None).expect("put");
    assert_eq!(back.text(), original);
    // A removed member goes back at its place, with its text.
    let two = "{\n  \"a\": 1,\n  \"s\": {\"z\": 1.0, \"a\": 2},\n  \"b\": 3\n}\n";
    let document = doc(two);
    let text = document.text_at(&at).expect("text").to_owned();
    let value = document.get(&at).expect("value").clone();
    let position = document.position(&at);
    let removed = document.remove(&at).expect("remove");
    let back = removed
        .put(&at, &value, Some(&text), position)
        .expect("put");
    assert_eq!(back.text(), two);
    // Text that does not mean the value is refused.
    assert!(matches!(
        removed.put(&at, &value, Some("{\"z\": 2}"), position),
        Err(JsonError::Mismatch)
    ));
}

#[test]
fn an_element_goes_back_at_its_index() {
    let text = "{\n  \"l\": [\n    \"a\",\n    \"b\",\n    \"c\"\n  ]\n}\n";
    let at = path(&["l"]);
    let without = doc(text).remove_equal(&at, &json!("b")).expect("remove");
    let back = without.insert_element(&at, &json!("b"), 1).expect("insert");
    assert_eq!(back.text(), text);
    let first = doc(text).remove_equal(&at, &json!("a")).expect("remove");
    assert_eq!(
        first
            .insert_element(&at, &json!("a"), 0)
            .expect("insert")
            .text(),
        text
    );
    // An index past the end puts it last.
    let last = doc(text).remove_equal(&at, &json!("c")).expect("remove");
    assert_eq!(
        last.insert_element(&at, &json!("c"), 9)
            .expect("insert")
            .text(),
        text
    );
}
