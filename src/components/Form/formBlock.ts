import { ACTION_BUTTON_TEXTS } from "@/common/enums/actionButtonTexts"
import { notEmpty } from "@/common/utils/notEmpty"
import { ReplyMarkup } from "@/common/utils/replyMarkup"
import { Keyboard } from "grammy"
import { defaultButtonsRow } from "./consts/defaultButtonsRow"
import { FORM_BUTTON_ACTIONS } from "./enums/formButtonActions"
import { FormButtonProps } from "./types/formButtonProps"
import { FormInputProps } from "./types/formInputProps"
import { inputValueToString } from "./utils/inputValueToString"

// Field navigation is shared by replayable conversations and private inputs
// that must be handled before grammY can record an update.
export class FormBlock<T extends readonly FormInputProps[]> {
  protected keyboard?: Keyboard

  constructor(
    protected inputs: T,
    protected inputIndex: number,
    private buttonRows: FormButtonProps[][] = defaultButtonsRow
  ) {
    this.refreshKeyboardButtons()
  }

  private refreshKeyboardButtons() {
    this.keyboard = new Keyboard(this.availableKeyboardButtons).resized(true)
  }

  private get availableKeyboardButtons() {
    return this.buttonRows.map((row) => {
      return row
        .filter((button) => {
          switch (button.action) {
            case FORM_BUTTON_ACTIONS.PREV:
              return notEmpty(this.prevInput)
            case FORM_BUTTON_ACTIONS.NEXT:
              return notEmpty(
                this.input && (this.input.optional || this.input.default)
              )
            default:
              return true
          }
        })
        .map((button) => {
          let text = button.text
          switch (button.action) {
            case FORM_BUTTON_ACTIONS.PREV:
              if (this.prevInput)
                text = `${text} ${
                  this.prevInput.alias || this.prevInput.name
                }`.toLowerCase()
              break
            case FORM_BUTTON_ACTIONS.NEXT:
              if (this.nextInput) {
                text = `${
                  this.nextInput.alias || this.nextInput.name
                } ${text}`.toLowerCase()
              } else if (text === ACTION_BUTTON_TEXTS.NEXT) {
                text = "Завершить"
              }
              break
          }
          return {
            ...button,
            text,
          }
        })
    })
  }

  getButtonAction(text: string): FormButtonProps | undefined {
    for (const row of this.availableKeyboardButtons) {
      for (const button of row) {
        if (button.text === text) {
          return button
        }
      }
    }
  }

  get input(): FormInputProps | undefined {
    return this.inputs[this.inputIndex]
  }

  get inputKeyboard() {
    this.refreshKeyboardButtons()

    if (this.input) {
      const selectorKeyboard =
        this.input.values && this.input.values.length > 0
          ? new Keyboard(
              this.input.values.map((value) => [inputValueToString(value)])
            )
          : undefined

      const keyboard = selectorKeyboard
        ? this.keyboard
          ? this.keyboard.append(selectorKeyboard)
          : selectorKeyboard
        : this.keyboard

      return keyboard
        ? ReplyMarkup.keyboard(keyboard)
        : ReplyMarkup.emptyKeyboard
    }
    return ReplyMarkup.emptyKeyboard
  }

  get nextInput(): FormInputProps | undefined {
    return this.inputs[this.inputIndex + 1]
  }

  get prevInput(): FormInputProps | undefined {
    return this.inputs[this.inputIndex - 1]
  }
}
