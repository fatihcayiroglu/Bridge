-- The shared state of pages being typed together is let go; the pages keep their text, and the next editor starts it again.
DROP TABLE IF EXISTS channel_page_ops;
DROP TABLE IF EXISTS channel_page_live;
