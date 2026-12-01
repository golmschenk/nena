from pathlib import Path

from nena_component_tools.task_iterator import create_task_iterator


def process_file(file_to_process: str) -> dict:
    relative_path = Path(file_to_process)
    if relative_path.is_absolute() or '..' in relative_path.parts:
        raise ValueError('input_file must be a path relative to input_data')

    content = (Path('input_data') / relative_path).read_text(encoding='utf-8')
    total = sum(map(int, content.split(',')))
    output_file = f'{relative_path.stem}.txt'
    (Path('output_data') / output_file).write_text(str(total), encoding='utf-8')
    return {'output_file': output_file, 'sum': total}


def main() -> None:
    for task in create_task_iterator():
        input_file = task.input_dictionary['input_file']
        result = process_file(input_file)
        task.emit_event({'input_file': input_file, 'result': result})


if __name__ == '__main__':
    main()
