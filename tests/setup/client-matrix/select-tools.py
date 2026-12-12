"""Optional offline language evaluation. Only the tool catalog and prompts reach the model."""
import json
import sys
from os.path import commonprefix
from pathlib import Path

from mlx_lm import generate, load
from mlx_lm.models.cache import make_prompt_cache, trim_prompt_cache

catalog, prompts = json.load(sys.stdin)
model, tokenizer = load(str(Path(sys.argv[1]).resolve(strict=True)))
instructions = """You are helping a student with their own Brightspace coursework.
Select the smallest set of tools that completes all requested tasks.
Only use tools available to a student. Do not add related tasks or act as an instructor.
Return only a JSON array of exact tool names. Include every independent task, with
no duplicates. Return [] for a general question that needs no course data.
The conversation already identifies English, the essay assignment, the Week 2
slide deck (Week 2.pdf), and the student's chosen study folder. All IDs are known.
Available tools:
""" + "\n".join(name + " " + description for name, description in catalog)
tokens = [
    tokenizer.apply_chat_template(
        [{"role": "system", "content": instructions}, {"role": "user", "content": prompt}],
        tokenize=True, add_generation_prompt=True, return_dict=False
    )
    for prompt in prompts
]
# Reuse the long tool catalog. Discard every question and answer between prompts.
shared = len(commonprefix(tokens))
cache = make_prompt_cache(model)
for i, prompt in enumerate(tokens):
    text = generate(model, tokenizer, prompt=prompt[shared if i else 0:], prompt_cache=cache, max_tokens=80)
    extra = cache[0].offset - shared
    if trim_prompt_cache(cache, extra) != extra:
        raise RuntimeError("A trimmable prompt cache is required")
    print(json.dumps(text), flush=True)
