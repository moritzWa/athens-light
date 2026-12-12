#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    // `athens-light history list|show|name ...` is for agents and scripts: it never opens a window.
    let args: Vec<String> = std::env::args().skip(1).collect();
    if args.first().map(String::as_str) == Some("history") {
        std::process::exit(athens_light_lib::history_cli::run(&args[1..]));
    }
    athens_light_lib::run()
}
