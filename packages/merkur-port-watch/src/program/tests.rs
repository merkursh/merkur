use super::{Instruction, Layout, program};

/// `inet_sock_set_state`'s format on Linux 6.8.
const FORMAT: &str = "name: inet_sock_set_state
ID: 1406
format:
\tfield:unsigned short common_type;\toffset:0;\tsize:2;\tsigned:0;
\tfield:unsigned char common_flags;\toffset:2;\tsize:1;\tsigned:0;
\tfield:unsigned char common_preempt_count;\toffset:3;\tsize:1;\tsigned:0;
\tfield:int common_pid;\toffset:4;\tsize:4;\tsigned:1;

\tfield:const void * skaddr;\toffset:8;\tsize:8;\tsigned:0;
\tfield:int oldstate;\toffset:16;\tsize:4;\tsigned:1;
\tfield:int newstate;\toffset:20;\tsize:4;\tsigned:1;
\tfield:__u16 sport;\toffset:24;\tsize:2;\tsigned:0;
\tfield:__u16 dport;\toffset:26;\tsize:2;\tsigned:0;
\tfield:__u16 family;\toffset:28;\tsize:2;\tsigned:0;
\tfield:__u16 protocol;\toffset:30;\tsize:2;\tsigned:0;
\tfield:__u8 saddr[4];\toffset:32;\tsize:4;\tsigned:0;
\tfield:__u8 daddr[4];\toffset:36;\tsize:4;\tsigned:0;
\tfield:__u8 saddr_v6[16];\toffset:40;\tsize:16;\tsigned:0;
\tfield:__u8 daddr_v6[16];\toffset:56;\tsize:16;\tsigned:0;

print fmt: \"family=%s protocol=%s ...\"
";

#[test]
fn the_layout_is_where_the_format_says() {
    let layout = Layout::parse(FORMAT).unwrap();
    assert_eq!(
        layout,
        Layout {
            skaddr: 8,
            oldstate: 16,
            newstate: 20,
            sport: 24,
            family: 28,
            protocol: 30,
            saddr: 32,
            saddr_v6: 40,
        }
    );
    assert_eq!(
        Layout::parse(&FORMAT.replace(
            "__u16 sport;\toffset:24;\tsize:2;",
            "__u32 sport;\toffset:24;\tsize:4;"
        )),
        None,
        "a field of another size"
    );
    assert_eq!(
        Layout::parse(&FORMAT.replace("protocol", "proto")),
        None,
        "a field missing"
    );
}

#[test]
fn every_jump_lands_on_an_instruction_and_the_program_ends_in_exit() {
    let code = program(Layout::parse(FORMAT).unwrap(), 1000, 7, 8);
    assert!(code.iter().any(|i| i.code == 0x95), "it exits");
    // The drop counter's map is named too, and taken one at a time.
    assert!(code.iter().any(|i| i.code == 0x18 && i.immediate == 8));
    assert!(
        code.iter().any(|i| i.code == 0xdb),
        "the drop count is added atomically"
    );
    for (index, instruction) in code.iter().enumerate() {
        if matches!(instruction.code, 0x15 | 0x55 | 0x56) {
            let target = i64::try_from(index).unwrap() + 1 + i64::from(instruction.offset);
            let target = usize::try_from(target).unwrap();
            assert!(
                target > index && target < code.len(),
                "{index}: {instruction:?}"
            );
        }
    }
    // The map is named by its descriptor in a two-slot immediate load.
    let load = code.iter().position(|i| i.code == 0x18).unwrap();
    assert_eq!(code[load].immediate, 7);
    assert_eq!(code[load].registers >> 4, 1);
    assert_eq!(
        code[load + 1],
        Instruction {
            code: 0,
            registers: 0,
            offset: 0,
            immediate: 0
        }
    );
    // The uid is compared as 32 bits.
    assert!(code.iter().any(|i| i.code == 0x56 && i.immediate == 1000));
}
