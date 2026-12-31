"""multilingual-e5-small on the processor: the model Hindsight uses here, so that only the search differs."""
import numpy as np, onnxruntime as ort
from tokenizers import Tokenizer


class Embedder:
    def __init__(self, folder: str, threads: int = 4):
        options = ort.SessionOptions()
        options.intra_op_num_threads = threads
        self.model = ort.InferenceSession(f"{folder}/model.onnx", options, providers=["CPUExecutionProvider"])
        self.names = {i.name for i in self.model.get_inputs()}
        self.words = Tokenizer.from_file(f"{folder}/tokenizer.json")
        self.words.enable_truncation(512)
        self.words.enable_padding(pad_id=1, pad_token="<pad>")

    def __call__(self, texts: list[str], role: str) -> np.ndarray:
        read = self.words.encode_batch([f"{role}: {t}" for t in texts])
        ids, mask = np.array([r.ids for r in read]), np.array([r.attention_mask for r in read])
        feed = {"input_ids": ids, "attention_mask": mask, "token_type_ids": np.zeros_like(ids)}
        out = self.model.run(None, {k: v for k, v in feed.items() if k in self.names})[0]
        mean = (out * mask[..., None]).sum(1) / mask.sum(1, keepdims=True)
        return mean / np.linalg.norm(mean, axis=1, keepdims=True)
