import { Form } from "react-bootstrap";

// Name input shared by the save, rename and merge dialogs. The error appears
// after a submit attempt (`attempted`) and clears as soon as a name is typed;
// callers must still refuse to submit a blank name.
export default function ListNameField({
  label = "List name",
  value,
  onChange,
  attempted,
}: {
  label?: string;
  value: string;
  onChange: (value: string) => void;
  attempted: boolean;
}) {
  return (
    <Form.Group>
      <Form.Label>{label}</Form.Label>
      <Form.Control
        value={value}
        onChange={(e) => onChange(e.target.value)}
        isInvalid={attempted && !value.trim()}
        required
      />
      <Form.Control.Feedback type="invalid">Name is required. Please enter a name.</Form.Control.Feedback>
    </Form.Group>
  );
}
